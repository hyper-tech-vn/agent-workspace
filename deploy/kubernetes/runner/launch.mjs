import { readFile } from "node:fs/promises";
import { request } from "node:https";

const [action, id] = process.argv.slice(2);
const env = process.env;
const namespace = env.RUNNER_NAMESPACE;
const image = env.RUNNER_IMAGE;
const credentials = "/var/run/secrets/kubernetes.io/serviceaccount";
if (
  !["start", "status"].includes(action) ||
  !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id ?? "") ||
  !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(namespace ?? "") ||
  !/^[a-z0-9][a-z0-9.:/_-]+@sha256:[0-9a-f]{64}$/.test(image ?? "")
) throw Error("Expected scoped Kubernetes runner configuration and task UUID");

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
  args: ["node", "/app/server/worker.mjs", "/data/state", id, "/data/state/effective-config.json"],
  env: [
    { name: "TMPDIR", value: "/tmp" },
    { name: "WORKSPACE_PREVIEW", value: "1" },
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
    { name: "workspace", mountPath: "/data" },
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
            runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000,
            fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [worker],
          volumes: [
            { name: "workspace", persistentVolumeClaim: { claimName: "workspace-runner-state" } },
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
    recorded?.image !== image || recorded?.args?.[3] !== id
  ) throw Error("Kubernetes could not verify the exact worker: HTTP " + result.status);
  const terminal = result.value.metadata.deletionTimestamp ||
    result.value.status?.conditions?.some(({ type, status }) =>
      ["Complete", "Failed", "FailureTarget"].includes(type) && status === "True");
  if (terminal && action === "start") throw Error("Task Job already terminated; inspect checkpoint");
  if (action === "status") console.log(terminal ? "inactive" : "active");
}
