// Native discovery metadata only; never infer model access from a product catalog.
export function publicModels(raw) {
  const seen = new Set();
  const items = [];
  for (const item of (Array.isArray(raw?.items) ? raw.items : []).slice(
    0,
    100,
  )) {
    if (
      typeof item?.id !== "string" ||
      !/^[a-zA-Z0-9_.:/-]{1,100}$/.test(item.id) ||
      seen.has(item.id)
    )
      continue;
    seen.add(item.id);
    items.push({
      id: item.id,
      name:
        typeof item.name === "string"
          ? item.name.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120)
          : item.id,
    });
  }
  return {
    status: raw?.status === "available" ? "available" : "unavailable",
    items,
  };
}
export function antigravityModels(stdout) {
  return publicModels({
    status: "available",
    items: String(stdout)
      .split(/\r?\n/)
      .flatMap((line) => {
        const match = line.match(/^([a-zA-Z0-9_.:/-]+)\t([^\t]+)$/);
        return match ? [{ id: match[1], name: match[2] }] : [];
      }),
  });
}
