(function () {
  var button = document.getElementById('release-notes-open');
  var dialog = document.getElementById('release-notes-site');
  var title = document.getElementById('release-notes-site-title');
  var body = document.getElementById('release-notes-site-body');
  if (!button || !dialog || !title || !body) return;
  var info = null;
  fetch('/api/update/check?platform=win', { cache: 'no-store' })
    .then(function (response) { return response.json(); })
    .then(function (data) {
      info = data || {};
      var version = info.latest || info.version || '';
      var notes = String(info.notes || '').trim();
      if (!version || !notes) return;
      button.textContent = '查看 ' + version + ' 更新日志';
      button.hidden = false;
      function showNotes() {
        title.textContent = 'Agent Chat ' + version + ' 更新日志';
        body.textContent = notes;
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      }
      button.onclick = showNotes;
      var seen = 'agent-chat-site-notes-' + version;
      try {
        if (!sessionStorage.getItem(seen)) {
          sessionStorage.setItem(seen, '1');
          setTimeout(showNotes, 700);
        }
      } catch (e) {}
    })
    .catch(function () {});
})();
