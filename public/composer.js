const paths = {
  plus: ["M12 4v16", "M4 12h16"],
  send: ["M12 20V4", "m5 11 7-7 7 7"],
  shield: ["m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z", "M12 8v5", "M12 16h.01"],
  mic: [
    "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0V6Z",
    "M5 10v2a7 7 0 0 0 14 0v-2",
    "M12 19v3",
  ],
  stop: ["M7 7h10v10H7Z"],
};
export function composerIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [key, value] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.8",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }))
    svg.setAttribute(key, value);
  for (const d of paths[name] || []) {
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}
export function resizePrompt(prompt) {
  prompt.style.height = "auto";
  prompt.style.height = Math.min(160, Math.max(44, prompt.scrollHeight)) + "px";
}
export function dictationButton(prompt, error) {
  const Recognition =
    window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) return null;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "composer-icon voice";
  button.title = "Dictate message";
  button.setAttribute("aria-label", "Dictate message");
  button.setAttribute("aria-pressed", "false");
  button.append(composerIcon("mic"));
  let recognition;
  const finish = () => {
    recognition = null;
    button.setAttribute("aria-pressed", "false");
    button.title = "Dictate message";
  };
  button.addEventListener("click", () => {
    if (recognition) {
      recognition.stop();
      return;
    }
    const initial = prompt.value;
    recognition = new Recognition();
    recognition.lang = navigator.language || "en-US";
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      const text = Array.from(event.results)
        .map((result) => result[0].transcript)
        .join(" ");
      prompt.value =
        initial + (initial && !/\s$/.test(initial) ? " " : "") + text;
      prompt.dispatchEvent(new Event("input", { bubbles: true }));
    };
    recognition.onerror = (event) => {
      error.textContent =
        event.error === "not-allowed"
          ? "Microphone access was denied. You can continue typing."
          : "Dictation stopped. You can continue typing.";
      finish();
    };
    recognition.onend = finish;
    try {
      recognition.start();
      button.setAttribute("aria-pressed", "true");
      button.title = "Stop dictation";
    } catch {
      finish();
      error.textContent = "Dictation is unavailable. You can continue typing.";
    }
  });
  // Renders preserve the draft; terminate microphone capture when this composer leaves the page.
  const observer = new MutationObserver(() => {
    if (!button.isConnected) {
      recognition?.abort();
      observer.disconnect();
    }
  });
  observer.observe(document.querySelector("#app"), { childList: true });
  return button;
}
