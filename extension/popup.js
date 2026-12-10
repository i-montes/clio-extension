const $ = (id) => document.getElementById(id);

async function render() {
  const s = await chrome.runtime.sendMessage({ type: 'clio-status' });
  const dot = $('dot');
  dot.className = 'dot ' + (s.paused ? 'off' : s.hostConnected ? 'ok' : '');
  $('status').textContent = s.paused ? 'Paused: Clio cannot use the browser' : s.hostConnected ? 'Connected: Clio can use the browser' : 'Waiting for Clio\'s host (run: clio-browser install)';
  $('toggle').textContent = s.paused ? 'Resume Clio' : 'Pause Clio';
  $('toggle').className = s.paused ? 'resume' : '';
  $('detail').textContent = s.currentTabId != null ? `Working tab: ${s.currentTabId}` : '';
  $('toggle').onclick = async () => {
    await chrome.runtime.sendMessage({ type: 'clio-set-paused', paused: !s.paused });
    render();
  };
}
render();
