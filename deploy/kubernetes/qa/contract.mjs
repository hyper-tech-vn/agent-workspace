import { isIPv4 } from "node:net";

export const firstPort = 4100;
export const lastPort = 4199;
export const maxImageBytes = 4 * 1024 * 1024;

export function previewOrigin(peer, port) {
  const ip = peer?.replace(/^::ffff:/, "");
  const privateIp = ip && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
  if (!privateIp || !isIPv4(ip) || !Number.isInteger(port) || port < firstPort || port > lastPort)
    throw Error("QA requires the calling worker's private address and a preview port");
  return "http://" + ip + ":" + port;
}

function shortString(value, maximum) {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

export function previewRequest(input, peer) {
  const { port, path = "/", width = 1280, height = 720, steps = [] } = input;
  const origin = previewOrigin(peer, port);
  if (
    !shortString(path, 1024) || !path.startsWith("/") || new URL(path, origin).origin !== origin ||
    !Number.isInteger(width) || width < 320 || width > 1920 ||
    !Number.isInteger(height) || height < 240 || height > 1200 ||
    !Array.isArray(steps) || steps.length > 16
  ) throw Error("Invalid QA path, viewport or steps");
  for (const step of steps) {
    if (
      !step || !["click", "fill", "visible", "text"].includes(step.action) ||
      !shortString(step.selector, 200) ||
      (step.action === "fill" && (typeof step.value !== "string" || step.value.length > 500)) ||
      (step.action === "text" && !shortString(step.value, 500))
    ) throw Error("Invalid QA interaction");
  }
  return { origin, url: new URL(path, origin).href, width, height, steps };
}
