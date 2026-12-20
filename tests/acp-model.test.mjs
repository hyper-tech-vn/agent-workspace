import test from "node:test";
import assert from "node:assert/strict";
import { selectAcpModel } from "../server/adapters/acp-model.mjs";
test("ACP models use advertised config options with confirmed readback, including grouped values", async () => {
  const calls = [],
    rpc = {
      call: async (method, params) => {
        calls.push({ method, params });
        return { configOptions: [{ id: "pick-model", currentValue: "fast" }] };
      },
    };
  const opened = {
    configOptions: [
      {
        id: "pick-model",
        category: "model",
        type: "select",
        currentValue: "native",
        options: [{ group: "recommended", options: [{ value: "fast" }] }],
      },
    ],
  };
  assert.equal(await selectAcpModel(rpc, "s", opened, ""), "native");
  assert.equal(calls.length, 0);
  assert.equal(await selectAcpModel(rpc, "s", opened, "fast"), "fast");
  assert.deepEqual(calls[0], {
    method: "session/set_config_option",
    params: { sessionId: "s", configId: "pick-model", value: "fast" },
  });
  await assert.rejects(
    selectAcpModel(rpc, "s", opened, "missing"),
    /not advertised/,
  );
  await assert.rejects(
    selectAcpModel(
      { call: async () => ({ configOptions: [] }) },
      "s",
      opened,
      "fast",
    ),
    /did not confirm/,
  );
});
test("older native model selectors remain supported; unsupported overrides never silently disappear", async () => {
  const calls = [],
    rpc = { call: async (...args) => calls.push(args) },
    opened = {
      models: {
        currentModelId: "native",
        availableModels: [{ modelId: "fast" }],
      },
    };
  assert.equal(await selectAcpModel(rpc, "s", opened, "fast"), "fast");
  assert.equal(calls[0][0], "session/set_model");
  assert.equal(await selectAcpModel(rpc, "s", opened, ""), "native");
  await assert.rejects(
    selectAcpModel(rpc, "s", {}, "fast"),
    /does not advertise/,
  );
});
