import test from "node:test";
import assert from "node:assert/strict";
import { publicModels, antigravityModels } from "../server/model-catalog.mjs";
test("native model metadata is bounded and excludes credential configuration and duplicates", () => {
  const result = publicModels({
    status: "available",
    items: [
      { id: "native-model", name: "Model", token: "DO_NOT_RETURN" },
      { id: "native-model", name: "duplicate" },
      { id: "https://host/?token=DO_NOT_RETURN", name: "invalid" },
    ],
  });
  assert.deepEqual(result, {
    status: "available",
    items: [{ id: "native-model", name: "Model" }],
  });
  assert.equal(publicModels({}).status, "unavailable");
  assert.equal(
    publicModels({
      items: Array.from({ length: 200 }, (_, i) => ({ id: "model-" + i })),
    }).items.length,
    100,
  );
});
test("Antigravity picker uses only native tab separated model rows, never progress text", () => {
  assert.deepEqual(
    antigravityModels(
      "Fetching available models...\nmodel-one\tModel One\nmodel-two\tModel Two\n",
    ),
    {
      status: "available",
      items: [
        { id: "model-one", name: "Model One" },
        { id: "model-two", name: "Model Two" },
      ],
    },
  );
});
