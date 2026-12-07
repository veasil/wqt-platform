// Public instructional media; visibility follows login, without changing game state.
export function createTutorialGuide(themeToggle) {
  const tools = document.createElement('div');
  tools.className = 'header-tools';
  themeToggle.replaceWith(tools);
  tools.append(themeToggle);
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'tutorial-guide';
  button.className = 'button tutorial-guide-button';
  button.textContent = '操作指南';
  button.setAttribute('aria-haspopup', 'dialog');
  button.hidden = true;
  tools.append(button);
  let panel = null;
  function close() {
    if (!panel) return;
    const current = panel;
    panel = null;
    const video = current.querySelector('video');
    video.pause();
    video.removeAttribute('src');
    video.load();
    current.close();
    current.remove();
    if (!button.hidden) button.focus({ preventScroll: true });
  }
  button.onclick = () => {
    if (button.hidden || panel) return;
    panel = document.createElement('dialog');
    panel.className = 'tutorial-dialog';
    panel.setAttribute('aria-labelledby', 'tutorial-title');
    panel.innerHTML = `<div class="tutorial-heading"><div><h2 id="tutorial-title">操作指南</h2><p>守望者完整操作教程 · 5 分 33 秒 · 1080p</p></div><button type="button" class="button tutorial-close" aria-label="关闭操作指南" autofocus>×</button></div><video controls playsinline preload="metadata" aria-label="守望者完整操作教程"></video><div class="tutorial-error" role="alert" hidden><p>视频暂时无法播放，请检查网络后重试。</p><button type="button" class="button tutorial-retry">重新加载</button></div>`;
    const current = panel;
    const video = current.querySelector('video');
    const error = current.querySelector('.tutorial-error');
    video.src = '/player/media/guardian-tutorial-v4-1080p.mp4';
    video.addEventListener('error', () => { if (panel === current) error.hidden = false; });
    current.querySelector('.tutorial-retry').onclick = () => { error.hidden = true; video.load(); };
    current.querySelector('.tutorial-close').onclick = close;
    current.addEventListener('cancel', event => { event.preventDefault(); close(); });
    current.addEventListener('close', () => { if (panel === current) close(); });
    document.body.append(current);
    current.showModal();
  };
  window.addEventListener('pagehide', close);
  return {
    setAuthenticated(authenticated) {
      button.hidden = !authenticated;
      if (!authenticated) close();
    },
  };
}
