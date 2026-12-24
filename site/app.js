(() => {
  const root = document.documentElement;
  const theme = document.getElementById('theme');
  const pref = window.matchMedia('(prefers-color-scheme: dark)');
  try {
    const saved = localStorage.getItem('mw-theme');
    if (saved === 'dark' || saved === 'light') root.dataset.theme = saved;
  } catch {}
  const dark = () => root.dataset.theme ? root.dataset.theme === 'dark' : pref.matches;
  const syncTheme = () => theme.setAttribute('aria-pressed', String(dark()));
  syncTheme();
  pref.addEventListener('change', syncTheme);
  theme.addEventListener('click', () => {
    root.dataset.theme = dark() ? 'light' : 'dark';
    try { localStorage.setItem('mw-theme', root.dataset.theme); } catch {}
    syncTheme();
  });

  const steps = [...document.querySelectorAll('[data-state]')];
  const captured = document.getElementById('captured-hash');
  const live = document.getElementById('live-hash');
  const next = document.getElementById('next');
  const verdict = document.getElementById('verdict');
  const panel = document.getElementById('recall-panel');
  const byId = (id) => document.getElementById(id);
  // Fixed, fictional bytes. Hashes are SHA-256 of UTF-8 "export const PORT = N;\n".
  const hashes = { 8080: 'f85539aed1016b95914926edb7ac630a5aa0199ddcb49d8cd1022e1782495574', 8081: '484b2188ffaa86d01d64684cc0dd36ef1dadeee5823ce37a60dea3301e875f0a' };
  const state = [
    { source: 8080, saved: 8080, file: 'CAPTURED', title: 'Port is 8080.', status: 'VERIFIED', text: 'Recorded bytes match the live file. This memory can pass current recall.', next: 'Change source to 8081' },
    { source: 8081, saved: 8080, file: 'SOURCE CHANGED', title: 'Old port withheld.', status: 'STALE / BLOCKED', text: 'The source hash no longer matches. The old 8080 record stays available only for explicit history, not current recall.', next: 'Capture the new source' },
    { source: 8081, saved: 8081, file: 'RECAPTURED', title: 'Port is 8081.', status: 'VERIFIED', text: 'A new capture records the new bytes. Matching evidence can pass; the old record remains historical.', next: 'Run the lab again' }
  ];
  let idx = 0;
  function hashLabel(node, value) {
    const hash = hashes[value];
    node.textContent = hash.slice(0, 8) + '…';
    node.title = hash;
    node.setAttribute('aria-label', hash);
  }
  function render(i) {
    idx = i;
    const s = state[i];
    steps.forEach((button, n) => {
      button.classList.toggle('active', i === n);
      button.setAttribute('aria-pressed', String(i === n));
    });
    byId('file-status').textContent = s.file;
    byId('code-port').textContent = s.source;
    hashLabel(captured, s.saved);
    hashLabel(live, s.source);
    byId('recall-title').textContent = s.title;
    byId('recall-explanation').textContent = s.text;
    verdict.textContent = s.status;
    verdict.className = 'verdict ' + (i === 1 ? 'bad' : 'good');
    panel.classList.toggle('stale', i === 1);
    next.textContent = s.next + ' →';
  }
  steps.forEach((button) => button.addEventListener('click', () => render(Number(button.dataset.state))));
  next.addEventListener('click', () => render((idx + 1) % state.length));
  byId('reset').addEventListener('click', () => render(0));
  render(0);
  document.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        if (!navigator.clipboard || !window.isSecureContext) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(button.dataset.copy);
        button.textContent = 'Copied ✓';
      } catch {
        const field = document.createElement('textarea');
        field.value = button.dataset.copy;
        field.readOnly = true;
        field.setAttribute('aria-label', 'Command to copy');
        field.style.position = 'fixed';
        field.style.opacity = '0';
        document.body.appendChild(field);
        field.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch {}
        field.remove();
        button.focus();
        button.textContent = copied ? 'Copied ✓' : 'Copy manually';
      }
      window.setTimeout(() => { button.textContent = 'Copy'; }, 2200);
    });
  });
})();
