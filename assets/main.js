/* ===== 像素风作业作品集 · 交互脚本 ===== */
(function () {
  'use strict';

  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 背景萤火虫
  if (!reduceMotion) {
    var layer = document.querySelector('.sparkles');
    if (layer) {
      for (var i = 0; i < 14; i++) {
        var dot = document.createElement('i');
        dot.className = 'sparkle';
        dot.style.left = (Math.random() * 100).toFixed(1) + '%';
        dot.style.top = (18 + Math.random() * 58).toFixed(1) + '%';
        dot.style.animationDelay = (Math.random() * 5).toFixed(1) + 's';
        dot.style.animationDuration = (3 + Math.random() * 3).toFixed(1) + 's';
        layer.appendChild(dot);
      }
    }
  }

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
