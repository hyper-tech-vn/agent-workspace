// Recognize an explicit command in a new user turn. Quoted examples, historical
// messages and conditional requests do not activate the trusted deploy adapter.
export function explicitDeploymentRequest(prompt) {
  return /^(?:please\s+)?(?:deploy|triển khai)(?:\s+(?:it|now|đi|luôn|ngay|bản này|lên (?:dev|prod(?:uction)?)))*[.!]?$/iu.test(
    typeof prompt === "string" ? prompt.trim() : "",
  );
}

export function deploymentRequested(task) {
  return !task.contextImport && (task.deploy === true || explicitDeploymentRequest(task.prompt));
}
