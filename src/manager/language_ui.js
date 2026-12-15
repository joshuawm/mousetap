(() => {
  const names = {
    javascript: "JavaScript", typescript: "TypeScript", python: "Python 3", go: "Go",
    java: "Java", cpp: "C++", c: "C", rust: "Rust", swift: "Swift", php: "PHP",
    ruby: "Ruby", csharp: "C#", kotlin: "Kotlin", scala: "Scala", dart: "Dart",
    erlang: "Erlang", elixir: "Elixir", racket: "Racket",
  };
  const text = (key, ...values) => chrome.i18n.getMessage(key, values);
  const number = new Intl.NumberFormat(chrome.i18n.getUILanguage(), { maximumFractionDigits: 1 });
  function size(bytes) {
    if (bytes > 0 && bytes < 1024) return `${bytes} B`;
    if (bytes > 0 && bytes < 1048576) return `${number.format(bytes / 1024)} KB`;
    return `${number.format(bytes / 1048576)} MB`;
  }
  function showProgress(bar, label, progress) {
    if (!progress?.totalBytes) {
      bar.removeAttribute("value");
      label.textContent = text("preparing");
      return;
    }
    const percent = Math.min(100, Math.round(100 * progress.loadedBytes / progress.totalBytes));
    bar.value = percent;
    label.textContent = progress.phase === "verifying"
      ? text("verifying", String(progress.fileIndex), String(progress.fileCount))
      : `${size(progress.loadedBytes)} / ${size(progress.totalBytes)} · ${percent}%`;
  }
  function installError(message) {
    if (/sha-256/i.test(message)) return text("verifyError");
    if (/quota/i.test(message)) return text("spaceError");
    return text("downloadError");
  }
  globalThis.MousetapLanguages = { names, text, size, showProgress, installError };
})();
