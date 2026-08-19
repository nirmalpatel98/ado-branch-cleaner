const enabled = document.getElementById("enabled");
const protectedInput = document.getElementById("protected");
const save = document.getElementById("save");
const status = document.getElementById("status");

const DEFAULT_PROTECTED = [
  "main", "master", "develop", "development",
  "uat", "qa", "stage", "staging", "production", "prod"
];

function showStatus(message, ok = true) {
  status.textContent = message;
  status.style.color = ok ? "#107c10" : "#a4262c";
  setTimeout(() => { status.textContent = ""; }, 2500);
}

chrome.storage.local.get(
  { enabled: false, protectedBranches: DEFAULT_PROTECTED },
  (settings) => {
    enabled.checked = settings.enabled;
    protectedInput.value = settings.protectedBranches.join(", ");
  }
);

save.addEventListener("click", async () => {
  const protectedBranches = protectedInput.value
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);

  await chrome.storage.local.set({
    enabled: enabled.checked,
    protectedBranches
  });

  showStatus("Saved. Refresh the branches page if needed.");
});
