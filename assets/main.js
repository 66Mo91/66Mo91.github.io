(function () {
  'use strict';

  // 作业页左右方向键切换，Esc 返回目录
  var prev = document.querySelector('[data-nav="prev"]');
  var next = document.querySelector('[data-nav="next"]');
  var isHome = document.body.classList.contains('page-home');
  var backPage = document.body.getAttribute('data-back') || 'index.html';

  // 背景视频（循环接缝已在视频文件内用 xfade 处理，无需前端淡化）

  document.addEventListener('keydown', function (event) {
    var tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    if (event.key === 'ArrowLeft' && prev) {
      window.location.href = prev.getAttribute('href');
    } else if (event.key === 'ArrowRight' && next) {
      window.location.href = next.getAttribute('href');
    } else if (event.key === 'Escape' && !isHome) {
      window.location.href = backPage;
    }
  });
})();
