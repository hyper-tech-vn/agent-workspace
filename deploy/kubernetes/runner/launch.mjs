import { readFile } from "node:fs/promises";
import { request } from "node:https";

const [action, id] = process.argv.slice(2);
const env = process.env;
const namespace = env.RUNNER_NAMESPACE;
const image = env.RUNNER_IMAGE;
const previousImage = env.RUNNER_PREVIOUS_IMAGE;
const qaService = env.RUNNER_QA_SERVICE;
const digestReference = /^[a-z0-9][a-z0-9.:/_-]+@sha256:[0-9a-f]{64}$/;
const credentials = "/var/run/secrets/kubernetes.io/serviceaccount";
if (
  !["start", "status"].includes(action) ||
  !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id ?? "") ||
  !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(namespace ?? "") ||
  !digestReference.test(image ?? "") || (previousImage && !digestReference.test(previousImage)) ||
  (qaService && !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.svc:8080$/.test(qaService))
) throw Error("Expected scoped Kubernetes runner configuration and task UUID");

const layout = env.RUNNER_WORKER_LAYOUT
  ? JSON.parse(await readFile(env.RUNNER_WORKER_LAYOUT, "utf8"))
  : {
      uid: 1000, gid: 1000, state: "/data/state", home: "/data/home",
      claims: [{ name: "workspace", claim: "workspace-runner-state", path: "/data" }],
    };
const absolutePath = (value) =>
  typeof value === "string" && /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(value) &&
  !value.split("/").some((part) => part === "." || part === "..");
const dnsLabel = (value) => typeof value === "string" && /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(value);
const covered = (path) => layout.claims.some(({ path: root, readOnly }) =>
  !readOnly && (path === root || path.startsWith(root + "/")));
if (
  !Number.isInteger(layout.uid) || layout.uid < 999 || layout.uid > 65535 ||
  !Number.isInteger(layout.gid) || layout.gid < 1 || layout.gid > 65535 ||
  (layout.applyFsGroup !== undefined && typeof layout.applyFsGroup !== "boolean") ||
  !absolutePath(layout.state) || !absolutePath(layout.home) ||
  !Array.isArray(layout.claims) || layout.claims.length < 1 || layout.claims.length > 10 ||
  layout.claims.some(({ name, claim, path, readOnly }) =>
    !dnsLabel(name) || !dnsLabel(claim) || ["tmp", "shm"].includes(name) ||
    !absolutePath(path) || !(/^\/(data(?:\/|$)|var\/lib\/)/.test(path) ||
      (readOnly && /^\/(opt\/(?:skills|profile)(?:\/|$)|run\/brain-(?:jobs|browser)$)/.test(path))) ||
    (readOnly !== undefined && typeof readOnly !== "boolean")) ||
  new Set(layout.claims.map(({ name }) => name)).size !== layout.claims.length ||
  new Set(layout.claims.map(({ path }) => path)).size !== layout.claims.length ||
  !covered(layout.state) || !covered(layout.home)
) throw Error("Invalid trusted worker filesystem layout");

const name = "workspace-" + id;
const jobs = "/apis/batch/v1/namespaces/" + namespace + "/jobs";
const [token, ca] = await Promise.all([
  readFile(credentials + "/token", "utf8"),
  readFile(credentials + "/ca.crt"),
]);

async function api(method, path, value) {
  const body = value ? JSON.stringify(value) : undefined;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "kubernetes.default.svc",
      path, method, ca, signal: AbortSignal.timeout(4000),
      headers: {
        Authorization: "Bearer " + token.trim(),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
    }, (res) => {
      let chunks = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        chunks += chunk;
        if (chunks.length > 256 * 1024) req.destroy(Error("Unexpected Kubernetes response size"));
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode, value: JSON.parse(chunks) }); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const worker = {
  name: "worker",
  image,
  args: ["node", "/app/server/worker.mjs", layout.state, id, layout.state + "/effective-config.json"],
  env: [
    { name: "HOME", value: layout.home },
    ...(layout.claims.some(({ path, readOnly }) => path === "/opt/profile/runtime" && readOnly) ? [
      { name: "WORKSPACE_CORE_PACKAGE", value: "/app/package.json" },
      { name: "BRAIN_OPERATOR_CLIENT", value: "/opt/profile/runtime/hypertech-ops" },
    ] : []),
    { name: "TMPDIR", value: "/tmp" },
    { name: "WORKSPACE_PREVIEW", value: "1" },
    ...(qaService ? [
      { name: "QA_SERVICE", value: qaService },
      { name: "QA_PREVIEW_HOST", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } },
    ] : []),
  ],
  securityContext: {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  },
  resources: {
    requests: { cpu: "250m", memory: "512Mi", "ephemeral-storage": "256Mi" },
    limits: { cpu: "2", memory: "3Gi", "ephemeral-storage": "2Gi" },
  },
  volumeMounts: [
    ...layout.claims.map(({ name, path, readOnly = false }) => ({ name, mountPath: path, readOnly })),
    { name: "tmp", mountPath: "/tmp" },
    { name: "shm", mountPath: "/dev/shm" },
  ],
};
if (action === "start") {
  const result = await api("POST", jobs, {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name, labels: { "app.kubernetes.io/name": "workspace-worker" } },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 3600,
      ttlSecondsAfterFinished: 300,
      template: {
        metadata: { labels: { "app.kubernetes.io/name": "workspace-worker" } },
        spec: {
          serviceAccountName: "workspace-worker",
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          restartPolicy: "Never",
          terminationGracePeriodSeconds: 20,
          securityContext: {
            runAsNonRoot: true, runAsUser: layout.uid, runAsGroup: layout.gid,
            ...(layout.applyFsGroup === false ? {} : {
              fsGroup: layout.gid, fsGroupChangePolicy: "OnRootMismatch",
            }),
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [worker],
          volumes: [
            ...layout.claims.map(({ name, claim, readOnly = false }) =>
              ({ name, persistentVolumeClaim: { claimName: claim, readOnly } })),
            { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
            { name: "shm", emptyDir: { medium: "Memory", sizeLimit: "128Mi" } },
          ],
        },
      },
    },
  });
  if (result.status === 201) process.exit(0);
  if (result.status !== 409) throw Error("Kubernetes Job creation failed: HTTP " + result.status);
}

const result = await api("GET", jobs + "/" + name);
if (result.status === 404 && action === "status") {
  console.log("inactive");
} else {
  const recorded = result.value.spec?.template?.spec?.containers?.[0];
  if (
    result.status !== 200 ||
    result.value.metadata?.labels?.["app.kubernetes.io/name"] !== "workspace-worker" ||
    !(recorded?.image === image || (action === "status" && previousImage && recorded?.image === previousImage)) ||
    recorded?.args?.[3] !== id ||
    recorded?.args?.[2] !== layout.state
  ) throw Error("Kubernetes could not verify the exact worker: HTTP " + result.status);
  const terminal = result.value.metadata.deletionTimestamp ||
    result.value.status?.conditions?.some(({ type, status }) =>
      ["Complete", "Failed", "FailureTarget"].includes(type) && status === "True");
  if (terminal && action === "start") throw Error("Task Job already terminated; inspect checkpoint");
  if (action === "status") console.log(terminal ? "inactive" : "active");
}
