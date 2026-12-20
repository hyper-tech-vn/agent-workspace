// Honor the model IDs advertised by this native session, not a guessed catalog.
export async function selectAcpModel(rpc, sessionId, opened, requested) {
  const option = opened.configOptions?.find(
    (o) => o.type === "select" && (o.category === "model" || o.id === "model"),
  );
  const current = option?.currentValue || opened.models?.currentModelId;
  if (!requested || requested === current) return current;
  if (option) {
    const values = (option.options || []).flatMap((o) => o.options || [o]);
    if (!values.some((o) => o.value === requested))
      throw Error(
        "Configured model is not advertised by this native Antigravity session",
      );
    const result = await rpc.call("session/set_config_option", {
      sessionId,
      configId: option.id,
      value: requested,
    });
    const actual = result.configOptions?.find(
      (o) => o.id === option.id,
    )?.currentValue;
    if (actual !== requested)
      throw Error("Native Antigravity did not confirm the configured model");
    return actual;
  }
  if (opened.models?.availableModels?.some((m) => m.modelId === requested)) {
    await rpc.call("session/set_model", { sessionId, modelId: requested });
    return requested;
  }
  throw Error(
    "Native Antigravity does not advertise the configured model; clear the model setting to use its native default",
  );
}
