/** 肥鱼日记：手写客户端模块，不经构建，不依赖宿主内部 UI 包。 */
window.__ModuleLoader__.load({
  id: 'feiyu-notes',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;
    const PANEL_ID = 'feiyu-notes';
    const API = '/feiyu-notes';

    const CSS = `
      .feiyu-reader {
        --fy-bg: var(--dsw-alias-bg-base);
        --fy-paper: var(--dsw-alias-bg-layer-1);
        --fy-soft: var(--dsw-alias-bg-layer-2);
        --fy-line: var(--dsw-alias-border-l1);
        --fy-ink: var(--dsw-alias-label-primary);
        --fy-muted: color-mix(in srgb, var(--dsw-alias-label-primary) 82%, var(--dsw-alias-bg-base));
        --fy-accent: var(--dsw-alias-brand-primary);
        --fy-error: var(--dsw-alias-state-error-primary);
        --fy-reading: "HarmonyOS Sans SC", "Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
        display: flex;
        flex-direction: column;
        height: 100%;
        max-height: 100%;
        min-height: 0;
        min-width: 0;
        overflow: hidden;
        container-type: inline-size;
        color-scheme: light;
        background: var(--fy-bg);
        color: var(--fy-ink);
        font: 15px/1.6 var(--fy-reading);
        letter-spacing: normal;
      }
      .feiyu-reader * { box-sizing: border-box; }
      [data-ds-dark-theme] .feiyu-reader, .feiyu-reader[data-ds-dark-theme] { color-scheme: dark; }
      .feiyu-reader :where(button, input) { font: inherit; color: inherit; }
      .feiyu-reader button { cursor: pointer; border: 0; }
      .feiyu-reader button:disabled { cursor: default; opacity: .5; }
      .feiyu-reader button:focus-visible, .feiyu-reader input:focus-visible,
      .feiyu-reader a:focus-visible, .feiyu-reader summary:focus-visible {
        outline: 2px solid var(--fy-accent);
        outline-offset: 3px;
      }
      .feiyu-reader button:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 3px; }
      .feiyu-reader h1, .feiyu-reader h2, .feiyu-reader h3, .feiyu-reader p { margin: 0; }
      .feiyu-reader a { color: var(--fy-accent); }

      .fy-top {
        width: 100%; max-width: 1500px; margin: 0 auto; padding: 24px 32px 0;
        display: flex; flex: 0 0 auto; align-items: center; justify-content: space-between; gap: 16px;
      }
      .fy-brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
      .fy-brand > div { min-width: 0; }
      .fy-fish {
        width: 43px; height: 43px; flex: 0 0 auto; display: grid; place-items: center;
        background: var(--fy-soft); color: var(--fy-accent); border-radius: 17px 17px 17px 5px;
      }
      .fy-brand h1 { font-size: 19px; font-weight: 600; letter-spacing: normal; white-space: nowrap; }
      .fy-meta { font-size: 13px; color: var(--fy-muted); margin-top: 3px !important; overflow-wrap: anywhere; }
      .fy-tools { display: flex; flex: 0 0 auto; gap: 18px; flex-wrap: wrap; align-items: center; font-size: 13px; }
      .fy-tools button, .fy-tools a { white-space: nowrap; }
      .fy-text-button { background: none; padding: 0; color: var(--fy-accent) !important; }
      .fy-nav {
        width: 100%; max-width: 1500px; margin: 18px auto 0; padding: 0 32px;
        display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: 0 29px;
      }
      .fy-nav button {
        display: flex; flex: 0 0 auto; align-items: center; gap: 9px; background: none; color: var(--fy-ink); white-space: nowrap;
        padding: 9px 4px 12px; border-bottom: 3px solid transparent; font-size: 15px;
      }
      .fy-nav button[aria-current=page] { color: var(--fy-ink); border-bottom-color: var(--fy-accent); font-weight: 600; }
      .fy-count { font-size: 13px; font-weight: 400; background: var(--fy-soft); border-radius: 4px; padding: 0 6px; color: var(--fy-ink); }
      .fy-alerts { width: calc(100% - 64px); max-width: 1436px; max-height: 25%; flex: 0 0 auto; overflow: auto; margin: 12px auto; }
      .fy-alerts:empty { display: none; }
      .fy-notice { padding: 11px 14px; background: var(--fy-soft); border-left: 2px solid var(--fy-accent); color: var(--fy-ink); font-size: 14px; line-height: 1.7; margin-bottom: 12px !important; overflow-wrap: anywhere; }
      .fy-alerts > :last-child { margin-bottom: 0 !important; }
      .fy-error { border-color: var(--fy-error); color: var(--fy-error); }

      /* 最小高度必须逐层放开，列表长度才不会撑大宿主面板。 */
      .fy-shell {
        width: calc(100% - 64px); max-width: 1436px; margin: 0 auto 16px; flex: 1 1 0;
        display: grid; grid-template-columns: 310px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr);
        min-height: 0; min-width: 0; overflow: hidden;
        border: 1px solid var(--fy-line); border-radius: 0 15px 15px 15px; background: var(--fy-paper);
      }
      .fy-catalog {
        display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden;
        border-right: 1px solid var(--fy-line); background: var(--fy-bg);
      }
      .fy-filter { display: flex; flex-direction: column; min-height: 0; padding: 20px; flex: 0 0 auto; max-height: 65%; border-bottom: 1px solid var(--fy-line); }
      .fy-search { display: flex; flex: 0 0 auto; align-items: center; gap: 8px; padding: 0 10px; border: 1px solid var(--fy-line); border-radius: 7px; background: var(--fy-paper); }
      .fy-search input { min-width: 0; width: 100%; border: 0; background: none; padding: 9px 0; font-size: 14px; }
      .fy-search input::placeholder { color: var(--fy-muted); opacity: 1; }
      .fy-refine { min-height: 0; margin-top: 12px; overflow-y: auto; }
      .fy-refine summary { position: sticky; top: 0; z-index: 1; cursor: pointer; background: var(--fy-bg); font-size: 14px; line-height: 1.7; }
      .fy-refine-active { margin-left: 10px; color: var(--fy-accent); }
      .fy-dates { display: grid; grid-template-columns: minmax(0, 1fr); align-items: center; gap: 8px; margin-top: 12px; color: var(--fy-ink); }
      .fy-dates label { display: grid; grid-template-columns: 1em minmax(0, 1fr); align-items: center; gap: 10px; min-width: 0; font-size: 13px; }
      .fy-dates input { display: block; width: 100%; min-width: 0; max-width: 100%; padding: 6px 8px; border: 1px solid var(--fy-line); border-radius: 4px; background: var(--fy-paper); font-size: 14px; }
      .fy-dates input:disabled { opacity: .5; }
      .fy-hint { font-size: 13px; line-height: 1.7; color: var(--fy-muted); margin-top: 9px !important; }
      .fy-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; }
      .fy-chip { padding: 4px 7px; border-radius: 5px; background: none; font-size: 14px !important; color: var(--fy-ink) !important; white-space: nowrap; }
      .fy-chip[aria-pressed=true] { background: var(--fy-soft); color: var(--fy-accent) !important; font-weight: 600; }
      .fy-list-meta { display: flex; flex: 0 0 auto; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: center; padding: 14px 21px 8px; font-size: 13px; color: var(--fy-ink); }
      .fy-list {
        position: relative; flex: 1 1 0; min-height: 0; min-width: 0; padding: 6px 10px 18px;
        overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; overflow-anchor: none;
      }
      .fy-entry { width: 100%; min-width: 0; display: block; text-align: left; background: none; padding: 15px 12px; border-radius: 7px; margin-bottom: 3px; border-left: 3px solid transparent !important; }
      .fy-entry[aria-current=true] { background: var(--fy-soft); border-left-color: var(--fy-accent) !important; }
      .fy-entry-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: start; gap: 6px; font-size: 13px; color: var(--fy-ink); }
      .fy-entry-top > span:first-child { flex: 1 1 90px; min-width: 0; overflow-wrap: anywhere; }
      .fy-entry-sources { display: block; font-size: 13px; line-height: 1.75; margin-top: 6px; overflow-wrap: anywhere; }
      .fy-entry-title { display: block; font-size: 15px; font-weight: 600; line-height: 1.75; margin-top: 8px; overflow-wrap: anywhere; }
      .fy-entry-copy { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: var(--fy-ink); font-size: 14px; line-height: 1.65; overflow-wrap: anywhere; }
      .fy-entry-title + .fy-entry-copy { margin-top: 6px; }
      .fy-badge { display: inline-block; flex-shrink: 0; padding: 1px 7px; border-radius: 4px; background: var(--fy-soft); color: var(--fy-accent); font: 13px/1.7 var(--fy-reading); white-space: nowrap; }
      .fy-badge-muted { color: var(--fy-muted); }

      .fy-reading { display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; }
      .fy-reading-head { display: flex; flex: 0 0 auto; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px 18px; padding: 16px 28px; border-bottom: 1px solid var(--fy-line); font-size: 13px; color: var(--fy-ink); }
      .fy-back-list { display: none; }
      .fy-reading-body {
        display: grid; grid-template-columns: minmax(0, 1fr) 260px; flex: 1 1 0; min-height: 0; min-width: 0;
        overflow: auto; overscroll-behavior: contain; overflow-anchor: none;
      }
      .fy-page { width: 100%; max-width: 48rem; margin: 0 auto; padding: 34px 32px 40px; min-width: 0; }
      .fy-page h2 { font-family: var(--fy-reading); color: var(--fy-ink); font-size: 26px; line-height: 1.5; letter-spacing: normal; font-weight: 600; margin: 13px 0 22px; overflow-wrap: anywhere; }
      .fy-dateline { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; font-size: 14px; color: var(--fy-ink); }
      .fy-body-copy { font-family: var(--fy-reading); color: var(--fy-ink); font-size: 17px; line-height: 1.85; letter-spacing: normal; max-width: 38em; white-space: pre-wrap; overflow-wrap: anywhere; }
      .fy-body-copy p+p { margin-top: 16px; }
      .fy-keywords { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 27px; }
      .fy-keyword { padding: 0; background: none; color: var(--fy-ink) !important; font-size: 14px !important; border-bottom: 1px solid var(--fy-line) !important; overflow-wrap: anywhere; }
      .fy-foot-note { font-size: 13px; color: var(--fy-muted); margin-top: 30px !important; line-height: 1.7; }
      .fy-margin { border-left: 1px solid var(--fy-line); background: var(--fy-bg); padding: 30px 24px; min-width: 0; overflow-wrap: anywhere; }
      .fy-margin > section { min-width: 0; }
      .fy-margin h3 { display: flex; justify-content: space-between; gap: 8px; font-size: 15px; font-weight: 600; margin-bottom: 12px; }
      .fy-margin p { font-size: 14px; line-height: 1.75; }
      .fy-margin section+section { margin-top: 30px; }
      .fy-side-item { padding: 13px 0 17px; border-bottom: 1px solid var(--fy-line); }
      .fy-side-item:first-of-type { padding-top: 3px; }
      .fy-side-item:last-child { border: 0; }
      .fy-side-meta { font-size: 13px; color: var(--fy-ink); margin-bottom: 7px; }
      .fy-side-link { display: block; width: 100%; padding: 0; background: none; text-align: left; font-size: 14px !important; line-height: 1.75; overflow-wrap: anywhere; }
      .fy-side-label { display: block; font-size: 13px; color: var(--fy-accent); margin-top: 8px; }
      .fy-sources { margin-top: 34px; border-top: 1px solid var(--fy-line); padding-top: 20px; }
      .fy-sources h3 { font-size: 14px; font-weight: 500; margin-bottom: 5px; }
      .fy-source-row { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: start; padding: 14px 0; border-bottom: 1px solid var(--fy-line); }
      .fy-source-row:last-child { border: 0; }
      .fy-source-day { flex: 0 0 auto; font-size: 13px; color: var(--fy-ink); padding-top: 2px; }
      .fy-source-row button { flex: 1 1 220px; min-width: 0; background: none; padding: 0; text-align: left; font-size: 14px; line-height: 1.75; overflow-wrap: anywhere; }
      .fy-quote summary { cursor: pointer; font-size: 14px; color: var(--fy-ink); }
      .fy-quote blockquote { margin: 16px 0 0; padding-left: 15px; border-left: 2px solid var(--fy-line); color: var(--fy-ink); font: 17px/1.85 var(--fy-reading); white-space: pre-wrap; overflow-wrap: anywhere; }
      .fy-versions { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 20px; }
      .fy-versions button { padding: 5px 10px; background: none; font-size: 14px; border: 1px solid var(--fy-line); border-radius: 4px; }
      .fy-versions button[aria-pressed=true] { background: var(--fy-soft); color: var(--fy-accent); border-color: var(--fy-accent); }
      .fy-history { border-left: 1px solid var(--fy-line); padding: 0 0 17px 14px; position: relative; }
      .fy-history:before { content: ""; position: absolute; width: 7px; height: 7px; border: 2px solid var(--fy-line); border-radius: 50%; background: var(--fy-paper); left: -4px; top: 5px; }
      .fy-history-current:before { background: var(--fy-accent); border-color: var(--fy-accent); }
      .fy-history button { background: none; padding: 0; text-align: left; color: var(--fy-accent); font-size: 14px; }
      .fy-history small { display: block; font-size: 13px; line-height: 1.75; color: var(--fy-ink); margin-top: 5px; }
      .fy-history p { font-size: 13px; color: var(--fy-ink); margin-top: 5px; }
      .fy-hand-paper { background-image: none; font-family: var(--fy-reading); color: var(--fy-ink); font-size: 17px; line-height: 1.85; letter-spacing: normal; white-space: pre-wrap; overflow-wrap: anywhere; padding-bottom: 32px; margin-top: 26px; }
      .fy-forget { display: flex; justify-content: flex-end; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 32px; font-size: 14px; }
      .fy-forget button { background: none; padding: 0; font-size: 14px; color: var(--fy-muted); }
      .fy-danger { color: var(--fy-error) !important; }
      .fy-empty { padding: 40px 16px; text-align: center; color: var(--fy-muted); font-size: 14px; }
      .fy-empty button { margin-top: 12px; }
      .fy-blank { min-height: 0; overflow: auto; padding: 60px 30px; color: var(--fy-muted); }
      .fy-blank h2 { font: 24px var(--fy-reading); margin-bottom: 12px; }
      .fy-bottom {
        display: flex; flex: 0 0 auto; width: 100%; max-width: 1500px; max-height: 30%; min-width: 0;
        margin: 0 auto; padding: 0 32px 16px; justify-content: space-between; align-items: start;
        gap: 20px; overflow: auto; font-size: 13px; color: var(--fy-muted);
      }
      .fy-bottom > p { min-width: 0; overflow-wrap: anywhere; }
      .fy-diagnostics { min-width: 0; width: 50%; max-width: 600px; }
      .fy-diagnostics summary { cursor: pointer; color: var(--fy-ink); }
      .fy-diagnostics pre { max-width: 100%; max-height: 160px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--fy-ink); font: 13px/1.7 monospace; padding: 12px; background: var(--fy-soft); border-radius: 5px; }

      @container(max-width:1380px) {
        .fy-shell { width: calc(100% - 48px); grid-template-columns: 300px minmax(0, 1fr); }
        .fy-reading-body { display: block; }
        .fy-margin { border-left: 0; border-top: 1px solid var(--fy-line); padding: 28px 32px; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 28px 32px; }
        .fy-margin section+section { margin-top: 0; }
        .fy-top { padding: 23px 24px 0; }
        .fy-nav { padding: 0 24px; }
        .fy-alerts { width: calc(100% - 48px); }
        .fy-bottom { padding-left: 24px; padding-right: 24px; }
      }
      @container(max-width:880px) {
        .fy-top { padding: 16px 18px 0; align-items: start; flex-wrap: wrap; gap: 12px; }
        .fy-fish { width: 37px; height: 37px; border-radius: 13px 13px 13px 4px; }
        .fy-brand { gap: 9px; flex: 1 1 160px; }
        .fy-brand h1 { font-size: 18px; }
        .fy-meta { font-size: 13px; }
        .fy-tools { font-size: 13px; gap: 6px 12px; justify-content: flex-end; max-width: 125px; }
        .fy-nav { padding: 0 18px; gap: 0 12px; margin-top: 12px; }
        .fy-nav button { font-size: 15px; gap: 6px; padding: 8px 4px 10px; }
        .fy-shell { width: calc(100% - 24px); display: block; margin-bottom: 14px; border-radius: 0 10px 10px 10px; }
        .fy-catalog { border: 0; height: 100%; }
        .fy-reading { display: none; height: 100%; }
        .fy-detail .fy-catalog { display: none; }
        .fy-detail .fy-reading { display: flex; }
        .fy-filter { padding: 18px; }
        .fy-dates { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
        .fy-list { padding: 5px 8px 20px; }
        .fy-entry { padding: 17px 12px; }
        .fy-entry-title { font-size: 15px; }
        .fy-entry-copy { font-size: 14px; }
        .fy-entry-top { font-size: 13px; }
        .fy-reading-head { padding: 16px 20px; }
        .fy-back-list { display: inline; }
        .fy-page { padding: 26px 23px 33px; }
        .fy-page h2 { margin-top: 15px; }
        .fy-body-copy { font-size: 17px; line-height: 1.85; }
        .fy-margin { padding: 24px 23px; display: block; }
        .fy-margin section+section { margin-top: 26px; }
        .fy-margin h3 { font-size: 15px; }
        .fy-margin p, .fy-side-link, .fy-source-row button { font-size: 14px !important; }
        .fy-bottom { padding: 0 18px 12px; display: block; }
        .fy-diagnostics { margin-top: 8px; width: 100%; }
        .fy-alerts { width: calc(100% - 24px); }
        .fy-hand-paper { font-size: 17px; }
      }
      @container(max-width:440px) {
        .fy-nav { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0 10px; }
        .fy-nav button { justify-content: center; }
        .fy-dates { grid-template-columns: minmax(0, 1fr); }
      }
      @media(prefers-reduced-motion:no-preference) {
        .fy-page { animation: none; }
      }
    `;

    function Icon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 20;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', role: 'img',
        'aria-label': '肥鱼日记', style: { display: 'block', opacity: props && props.active ? 1 : 0.72 } },
      h('ellipse', { cx: 14, cy: 12, rx: 7.6, ry: 5.2, stroke: 'currentColor', strokeWidth: 1.5 }),
      h('path', { d: 'M6.9 12 L2 8.2 L2 15.8 Z', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }),
      h('circle', { cx: 18.4, cy: 10.6, r: 1.05, fill: 'currentColor' }));
    }

    const latest = (review) => review.versions[review.versions.length - 1];
    const groupLabel = (review) => review.origin === 'revisit' ? '自主回望' : review.group === 0 ? '全局回顾' : `第 ${review.group} 组`;
    const isDraft = (review) => review.origin !== 'revisit' && review.status !== 'retained';
    const statusLabel = (status, origin) => status === 'withdrawn' && origin === 'revisit' ? '已放下'
      : ({ active: '草稿', retained: '已留下', needsReview: '待复核', withdrawn: '已撤回' })[status];
    const kindLabel = (kind, origin) => kind === '撤回' && origin === 'revisit' ? '放下' : kind;
    const versionLabel = (version, index, origin) => index === 0 ? '原稿'
      : version.kind === '撤回' ? `${kindLabel(version.kind, origin)}理由` : `修订 ${index}`;
    const emptyView = (tab) => ({ tab, id: null, query: '', from: '', to: '', type: 'all', version: null,
      detail: false, returnReview: null, focus: null, filtersOpen: false });
    const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });

    function entryTab(entry) {
      switch (entry.kind) {
        case 'note': return 'note';
        case 'essay': return 'essay';
        default: return 'diary';
      }
    }

    function entryExcerpt(text, limit = 28) {
      const trimmed = text.trim();
      const first = trimmed.split(/[。！？\n]/, 1)[0] || trimmed;
      let heading = '';
      let count = 0;
      let shortened = false;
      for (const { segment } of graphemes.segment(first)) {
        if (count === limit) { shortened = true; break; }
        heading += segment;
        count++;
      }
      return { title: shortened ? `${heading}…` : first || '空白记录',
        preview: trimmed.slice(heading.length).replace(/^[。！？\s]+/u, '') };
    }
    const excerpt = (text, limit = 28) => entryExcerpt(text, limit).title;

    function dateLabel(date, full = false) {
      if (!date) return '未注明日期';
      const [year, month, day] = date.split('-');
      return full ? `${year} 年 ${Number(month)} 月 ${Number(day)} 日` : `${month} / ${day}`;
    }

    function Badge({ status, origin, text }) {
      return h('span', { className: `fy-badge${status === 'withdrawn' || text ? ' fy-badge-muted' : ''}` }, text || statusLabel(status, origin));
    }

    function Body({ text }) {
      return h('div', { className: 'fy-body-copy' }, text.split(/\n\s*\n/).map((part, index) => h('p', { key: index }, part)));
    }

    function Panel() {
      const [phase, setPhase] = useState('loading');
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const [tick, setTick] = useState(0);
      const [refreshing, setRefreshing] = useState(false);
      const [view, setView] = useState(() => emptyView('diary'));
      const [confirming, setConfirming] = useState(null);
      const scroll = useRef({ listKey: null, listTop: 0, readingKey: null, focus: null, revealList: false });

      useEffect(() => {
        let alive = true;
        fetch(`${API}/state`, { headers: { Accept: 'application/json' } })
          .then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
          .then((value) => {
            if (!alive) return;
            setData(value);
            setPhase('ready');
            setError('');
          })
          .catch((err) => {
            if (!alive) return;
            setError(`读不到档案：${String(err.message || err)}`);
            setPhase('error');
          })
          .finally(() => { if (alive) setRefreshing(false); });
        return () => { alive = false; };
      }, [tick]);

      function refresh() {
        setRefreshing(true);
        setTick((n) => n + 1);
      }

      function changeView(next) {
        scroll.current.focus = next.focus || null;
        scroll.current.revealList = next.focus === 'title' || next.focus === 'list';
        if (next.focus === 'title') scroll.current.readingKey = null;
        setConfirming(null);
        setView((previous) => ({ ...previous, focus: null, ...next }));
      }

      function focusElement(element, target) {
        if (element && scroll.current.focus === target) {
          element.focus({ preventScroll: true });
          scroll.current.focus = null;
        }
      }

      function forget(id) {
        setBusy(id);
        fetch(`${API}/forget`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
        })
          .then((r) => r.json().catch(() => ({})).then((body) => {
            if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
            return body;
          }))
          .then(() => {
            // 删除后重读服务端，来源断开、回望撤下和 ID 变化由同一份状态反映。
            setConfirming(null);
            setError('');
            refresh();
          })
          .catch((err) => setError(`删不掉：${String(err.message || err)}`))
          .finally(() => setBusy(''));
      }

      const d = data || {};
      const entries = d.diary || [];
      const diary = entries.filter((entry) => entryTab(entry) === 'diary');
      const notes = entries.filter((entry) => entryTab(entry) === 'note');
      const essays = entries.filter((entry) => entryTab(entry) === 'essay');
      const handNotes = d.handNotes || [];
      const reviews = (d.reviews || []).filter((review) => review.versions.length > 0);
      const retainedCount = reviews.filter((review) => review.status === 'retained').length;
      const draftCount = reviews.filter(isDraft).length;
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const rows = { diary, hand: handNotes, note: notes, essay: essays, review: reviews }[view.tab];
      const currentVersion = (item) => view.tab === 'review' ? latest(item) : item;
      const sourceDates = (item) => view.tab === 'review'
        ? [...new Set(latest(item).ids.map((id) => byId.get(id)?.date).filter(Boolean))]
        : item.date ? [item.date] : [];
      const found = rows.filter((item) => {
        const version = currentVersion(item);
        const haystack = [version.text, ...(item.keywords || []), ...(view.tab === 'review'
          ? version.ids.map((id) => byId.get(id)?.text || '') : [])].join(' ').toLowerCase();
        return (!view.query.trim() || haystack.includes(view.query.trim().toLowerCase()))
          && (view.type === 'all' || view.type === item.status)
          && ((!view.from && !view.to) || sourceDates(item).some((date) =>
            (!view.from || date >= view.from) && (!view.to || date <= view.to)));
      });
      const item = found.find((row) => row.id === view.id) || found[0];
      const versionIndex = view.tab === 'review' && item
        ? view.id === item.id && view.version !== null ? Math.min(view.version, item.versions.length - 1) : item.versions.length - 1
        : view.tab === 'essay' && item && view.id === item.id && view.version !== null
          ? Math.min(view.version, item.versions.length - 1)
        : null;
      const version = item && (versionIndex !== null ? item.versions[versionIndex] : item);
      const auxiliaryError = view.tab === 'hand' ? d.handNotesError : view.tab === 'review' ? d.reviewsError : false;
      const filters = view.tab === 'review' ? [['all', '全部'], ['active', '草稿'], ['retained', '已留下'], ['needsReview', '待复核'], ['withdrawn', '撤回 / 放下']] : [];
      const tabLabel = { diary: '日记', hand: '手写笺', note: '随手记', essay: '水底', review: '回望' }[view.tab];
      let countLabel = view.tab === 'essay' ? `${found.length} 篇随笔` : `${found.length} 条${tabLabel}`;
      if (view.tab === 'review' && view.type === 'retained') countLabel = `${found.length} 条已留下`;
      else if (view.tab === 'review' && view.type === 'all' && reviews.some((review) => review.origin === 'revisit')) {
        countLabel = `${found.length} 条回望 · ${found.filter(isDraft).length} 条草稿`;
      }
      else if (view.tab === 'review' && view.type === 'all' && retainedCount > 0) {
        const retainedFound = found.filter((review) => review.status === 'retained').length;
        countLabel = `${found.length - retainedFound} 条草稿 · ${retainedFound} 条已留下`;
      }
      const listKey = JSON.stringify([view.tab, view.query, view.from, view.to, view.type]);
      const readingKey = JSON.stringify([listKey, item?.id, versionIndex]);

      function attachList(element) {
        if (!element) return;
        const saved = scroll.current;
        if (saved.listKey !== listKey) {
          saved.listKey = listKey;
          saved.listTop = 0;
        }
        // 窄屏隐藏列表时会产生零高度和滚动事件，不能覆盖返回位置。
        if (element.clientHeight > 0) {
          element.scrollTop = saved.listTop;
          if (saved.revealList) {
            const selected = element.querySelector('[aria-current="true"]');
            if (selected) {
              const bottom = selected.offsetTop + selected.offsetHeight;
              if (selected.offsetTop < element.scrollTop) element.scrollTop = selected.offsetTop;
              else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
            }
            saved.revealList = false;
          }
          saved.listTop = element.scrollTop;
        }
      }

      function attachReading(element) {
        if (element && element.clientHeight > 0 && scroll.current.readingKey !== readingKey) {
          element.scrollTop = 0;
          scroll.current.readingKey = readingKey;
        }
      }

      function openDiary(id, fromReview = false) {
        const returnReview = fromReview ? { ...view, id: item.id, version: versionIndex,
          listPosition: { key: scroll.current.listKey, top: scroll.current.listTop } } : view.returnReview;
        changeView({ ...emptyView(entryTab(byId.get(id))), id, detail: true, focus: 'title', returnReview });
      }

      function openReview(id) {
        changeView({ ...emptyView('review'), id, detail: true, focus: 'title' });
      }

      function openVersion(index) {
        changeView({ id: item.id, version: index, focus: 'version' });
      }

      function sourceRows(ids) {
        return ids.map((id) => {
          const source = byId.get(id);
          return h('div', { className: 'fy-source-row', key: id },
            h('span', { className: 'fy-source-day' }, source ? dateLabel(source.date) : '—'),
            source ? h('button', { type: 'button', 'data-source': id, onClick: () => openDiary(id, true) },
              excerpt(source.text, 55))
              : h('span', { className: 'fy-hint' }, '来源日记已不可用'));
        });
      }

      function renderReading() {
        const context = view.tab === 'hand' ? '手写笺 / 手写短笺' : view.tab === 'review'
          ? (item?.origin === 'revisit' ? '回望 / 自主回望' : item?.status === 'retained' ? '回望 / 已留下' : '回望 / 整理草稿')
          : view.tab === 'essay' ? '水底 / 随笔' : view.tab === 'note' ? '随手记 / 历史原文' : '日记 / 当时记下的事';
        const header = h('div', { className: 'fy-reading-head' },
          h('button', { type: 'button', className: 'fy-text-button fy-back-list', 'data-action': 'back-list',
            onClick: () => changeView({ detail: false, focus: 'list', id: item?.id || null }) }, '返回列表'),
          h('span', null, context),
          view.returnReview && ['diary', 'note', 'essay'].includes(view.tab) && h('button', { type: 'button', className: 'fy-text-button',
            'data-action': 'return-review', onClick: () => {
              const { listPosition, ...back } = view.returnReview;
              scroll.current.listKey = listPosition.key;
              scroll.current.listTop = listPosition.top;
              changeView({ ...back, detail: true, focus: 'title', returnReview: null });
            } }, '返回刚才的回望'));
        if (!item) return h('section', { className: 'fy-reading', 'aria-label': '阅读正文' }, header,
          h('div', { className: 'fy-blank' }, h('h2', null, auxiliaryError ? '暂时读不到这部分' : '这里还没有内容'),
            h('p', null, auxiliaryError ? '可以先翻日记，稍后刷新。' : '选择其他分类，或清除筛选。')));

        const title = h('h2', { key: 'title', tabIndex: -1, 'data-reading-title': true,
          ref: (element) => focusElement(element, 'title') }, excerpt(version.text));
        let page;
        let margin;
        if (view.tab === 'hand') {
          page = [h('div', { className: 'fy-dateline', key: 'date' }, '未注明日期', h(Badge, { text: '手写笺' })),
            title, h('div', { className: 'fy-hand-paper', key: 'text' }, item.text),
            h('p', { className: 'fy-foot-note', key: 'foot' }, '来自 手记.md')];
          margin = h('section', null, h('h3', null, '原样留着'), h('p', null, '短笺独立保存，按原文阅读。'),
            h('p', { className: 'fy-hint' }, '没有关联日记'));
        } else if (['diary', 'note', 'essay'].includes(view.tab)) {
          const related = reviews.filter((review) => review.versions.some((v) => v.ids.includes(item.id)));
          const linked = [];
          if (item.link) linked.push({ source: byId.get(item.link.id), label: item.link.type === 'correction' ? '更正了这篇' : '接着这篇往下写' });
          entries.filter((entry) => entry.link?.id === item.id).forEach((entry) => linked.push({ source: entry,
            label: entry.link.type === 'correction' ? '后来更正' : '后来的日记' }));
          page = [h('div', { className: 'fy-dateline', key: 'date' }, dateLabel(item.date, true),
            ['note', 'essay'].includes(item.kind) && h(Badge, { text: item.kind === 'essay' ? '水底' : '随手记' })), title,
          item.kind === 'essay' && h('div', { className: 'fy-versions', 'aria-label': '随笔阅读内容', key: 'versions' },
            h('button', { type: 'button', 'data-action': 'latest-essay', 'aria-pressed': versionIndex === null,
              ref: (element) => { if (versionIndex === null) focusElement(element, 'version'); },
              onClick: () => openVersion(null) }, '最新全文'),
            versionIndex !== null && h('span', { className: 'fy-hint' }, `${version.action}原文 · 第 ${versionIndex + 1} 次记录`)),
          item.kind === 'essay' && versionIndex !== null && h('p', { className: 'fy-notice', key: 'notice' },
            version.action === '续写' ? '当次续写的原文，只包含追加部分。' : `当次${version.action}的原文。`),
          h(Body, { key: 'body', text: version.text }),
          (item.keywords || []).length > 0 && h('div', { className: 'fy-keywords', 'aria-label': '日记关键词', key: 'keywords' },
            item.keywords.map((keyword) => h('button', { key: keyword, type: 'button', className: 'fy-keyword', 'data-keyword': keyword,
              onClick: () => changeView({ query: keyword, from: '', to: '', type: 'all', detail: false, focus: 'search', version: null, returnReview: null }) }, keyword))),
          h('p', { className: 'fy-foot-note', key: 'foot' }, item.kind === 'essay'
            ? versionIndex === null ? '随笔最新全文' : '随笔写作原文'
            : item.kind === 'note' ? '历史随手记，保留原文。' : '日记原文'),
          item.quote && h('details', { className: 'fy-sources fy-quote', key: 'quote', 'data-action': 'quote' },
            h('summary', null, '当时的原话片段'), h('blockquote', null, item.quote)),
          h('div', { className: 'fy-forget', key: 'forget' }, confirming === item.id
            ? [h('span', { key: 'question' }, '确定忘掉这条？关联的回望也会更新。'),
              h('button', { type: 'button', key: 'yes', className: 'fy-danger', 'data-action': 'confirm-forget',
                disabled: Boolean(busy) || refreshing || d.degraded, onClick: () => forget(item.id) }, busy === item.id ? '正在忘掉…' : '确定忘掉'),
              h('button', { type: 'button', key: 'no', disabled: Boolean(busy), onClick: () => setConfirming(null) }, '算了')]
            : h('button', { type: 'button', 'data-action': 'forget', disabled: Boolean(busy) || refreshing || d.degraded,
              title: d.degraded ? '档案只读，暂时无法删除' : '从档案里删掉这一条', onClick: () => setConfirming(item.id) }, '忘掉'))];
          margin = [item.kind === 'essay' && h('section', { key: 'essay-history' }, h('h3', null, '写作历史'),
            item.versions.map((v, index) => h('div', { key: index, className: `fy-history${index === versionIndex ? ' fy-history-current' : ''}` },
              h('button', { type: 'button', 'data-essay-version': index, 'aria-pressed': index === versionIndex,
                ref: (element) => { if (index === versionIndex) focusElement(element, 'version'); },
                onClick: () => openVersion(index) }, `${index + 1} · ${v.action}`, index === versionIndex ? '　正在读' : ''),
              h('small', null, new Date(v.at).toLocaleString('zh-CN', { hour12: false }))))),
          h('section', { key: 'reviews' }, h('h3', null, '后来再读', h('span', { className: 'fy-count' }, related.length)),
            d.reviewsError ? h('p', { className: 'fy-hint' }, '回望暂时读不到，可以稍后刷新。')
              : related.length ? related.map((review) => h('div', { className: 'fy-side-item', key: review.id },
                h('div', { className: 'fy-side-meta' }, groupLabel(review), '　', kindLabel(latest(review).kind, review.origin), '　', h(Badge, { status: review.status, origin: review.origin })),
                h('button', { type: 'button', className: 'fy-side-link', 'data-review': review.id, onClick: () => openReview(review.id) },
                  review.status === 'needsReview' ? '这条回望需要重新核对来源。' : excerpt(latest(review).text, 90),
                  h('span', { className: 'fy-side-label' }, review.versions.length > 1 ? '读回望，含修订历史' : '读回望'))))
                : h('p', { className: 'fy-hint' }, '还没有引用这篇的回望。')),
          linked.length > 0 && h('section', { key: 'linked' }, h('h3', null, '这件事的前后'),
            linked.map(({ source, label }, index) => h('div', { className: 'fy-side-item', key: index },
              h('div', { className: 'fy-side-meta' }, label, source && `　${dateLabel(source.date)}`),
              source ? h('button', { type: 'button', className: 'fy-side-link', 'data-diary': source.id, onClick: () => openDiary(source.id) }, excerpt(source.text))
                : h('p', { className: 'fy-hint' }, '关联日记已不可用'))))];
        } else {
          const old = versionIndex < item.versions.length - 1;
          const notice = item.status === 'retained' ? `${old ? '正在阅读旧版本。' : ''}这是我当时的理解，相关时会想起；以后也可以修正或放下，不是定论。`
            : item.status === 'needsReview' ? (item.origin === 'revisit' ? '来源有变化。这份理解待复核，暂不作为当前判断。' : '来源有变化。这份旧稿待复核，暂不作为当前判断。')
            : item.status === 'withdrawn' ? (item.origin === 'revisit' ? '这份理解已放下。原来的想法和放下理由仍可翻阅，不再作为当前判断。' : '这条回望已撤回。原稿和撤回理由仍可翻阅。')
              : old ? '正在阅读旧版本。最新修订保留在版本记录里。' : '';
          page = [h('div', { className: 'fy-dateline', key: 'date' }, groupLabel(item), h('span', null, version.stage), h(Badge, { status: item.status, origin: item.origin })),
            title, notice && h('p', { className: 'fy-notice', key: 'notice' }, notice),
            item.versions.length > 1 && h('div', { className: 'fy-versions', 'aria-label': '阅读版本', key: 'versions' },
              item.versions.map((v, index) => h('button', { key: index, type: 'button', 'data-version': index,
                'aria-pressed': index === versionIndex, ref: (element) => { if (index === versionIndex) focusElement(element, 'version'); },
                onClick: () => openVersion(index) }, versionLabel(v, index, item.origin), index === item.versions.length - 1 ? ' · 最新' : ''))),
            h(Body, { key: 'body', text: version.text }),
            h('div', { className: 'fy-sources', key: 'sources' }, h('h3', null, '这一版引用的日记 ', h('span', { className: 'fy-count' }, version.ids.length)), sourceRows(version.ids)),
            h('p', { className: 'fy-foot-note', key: 'foot' }, item.status === 'retained'
              ? '这份理解留给以后，不改写日记原文。' : item.origin === 'revisit'
                ? '保留当时的理解与修订，不改写日记原文。' : '回望是草稿，保留当时的想法，不改日记。')];
          margin = [h('section', { key: 'history' }, h('h3', null, '修订历史'), item.versions.map((v, index) =>
            h('div', { key: index, className: `fy-history${index === versionIndex ? ' fy-history-current' : ''}` },
              h('button', { type: 'button', 'data-history-version': index, 'aria-pressed': index === versionIndex, onClick: () => openVersion(index) },
                versionLabel(v, index, item.origin), index === versionIndex ? '　正在读' : ''),
              h('small', null, v.stage, '　', kindLabel(v.kind, item.origin)),
              h('p', null, '引用 ', v.ids.map((id) => dateLabel(byId.get(id)?.date)).join('、')))),
          h('p', { className: 'fy-hint' }, '按版本顺序排列。')),
          h('section', { key: 'group' }, h('h3', null, item.origin === 'revisit' ? '回望来源' : '整理位置'), h('p', null, groupLabel(item)),
            item.origin !== 'revisit' && item.group !== 0 && h('p', { className: 'fy-hint' }, '重温、串联、沉淀'))];
        }
        return h('section', { className: 'fy-reading', 'aria-label': '阅读正文', 'aria-busy': busy === item.id }, header,
          h('div', { className: 'fy-reading-body', 'data-scroll': 'reading', ref: attachReading }, h('article', { className: 'fy-page', key: `${view.tab}:${item.id}` }, page),
            h('aside', { className: 'fy-margin', 'aria-label': '关联与历史' }, margin)));
      }

      const facts = d.facts || {};
      const meta = [`本地存储 · ${diary.length} 条日记`];
      if (facts.days > 0) meta.push(`认识 ${facts.days} 天`);
      if (facts.nickname) meta.push(`他管我叫“${facts.nickname}”`);
      if (d.degraded) meta.push('档案只读');
      return h('div', { className: 'feiyu-reader', 'data-feiyu-reader': true,
        onKeyDown: (event) => { if (event.key === 'Escape' && view.detail) changeView({ detail: false, focus: 'list', id: item?.id || null }); } },
      h('style', null, CSS),
      h('header', { className: 'fy-top' }, h('div', { className: 'fy-brand' }, h('div', { className: 'fy-fish' }, h(Icon, { size: 29, active: true })),
        h('div', null, h('h1', null, '肥鱼日记'), h('p', { className: 'fy-meta' }, meta.join(' · ')))),
      h('div', { className: 'fy-tools' }, h('button', { type: 'button', className: 'fy-text-button', 'data-action': 'refresh',
        disabled: refreshing || Boolean(busy), onClick: refresh }, refreshing ? '正在刷新…' : '刷新'),
      h('a', { href: `${API}/export`, download: '', 'data-action': 'export' }, '导出档案'))),
      h('nav', { className: 'fy-nav', 'aria-label': '内容分类' }, [['diary', '日记', diary.length], ['hand', '手写笺', handNotes.length], ['note', '随手记', notes.length], ['essay', '水底', essays.length], ['review', '回望', reviews.length]].map(([tab, label, count]) =>
        h('button', { type: 'button', key: tab, 'data-tab': tab, 'aria-current': view.tab === tab ? 'page' : undefined,
          title: tab === 'review' ? `${reviews.length} 条回望：${draftCount} 条草稿，${retainedCount} 条已留下` : undefined,
          onClick: () => changeView(emptyView(tab)) }, label, h('span', { className: 'fy-count' }, count)))),
      h('div', { className: 'fy-alerts' },
        phase === 'loading' && h('p', { className: 'fy-notice', role: 'status' }, '翻档案…'),
        error && h('div', { className: 'fy-notice fy-error', role: 'alert' }, error, ' ',
          h('button', { type: 'button', className: 'fy-text-button', onClick: refresh, disabled: refreshing }, '再试一次')),
        data && d.ready === false && h('p', { className: 'fy-notice', role: 'status' }, '档案尚未就绪，可以稍后刷新。'),
        d.degraded && h('p', { className: 'fy-notice' }, '档案处于只读状态，仍可阅读和导出。'),
        d.handNotesError && h('p', { className: 'fy-notice', role: 'status' }, '手写笺暂时读不到，不影响阅读日记。'),
        d.reviewsError && h('p', { className: 'fy-notice', role: 'status' }, '回望暂时读不到，不影响阅读日记。')),
      data && h('main', { className: `fy-shell${view.detail ? ' fy-detail' : ''}`, 'data-detail': view.detail },
        h('aside', { className: 'fy-catalog', 'aria-label': '条目列表' },
          h('div', { className: 'fy-filter' }, h('label', { className: 'fy-search' },
            h('span', { 'aria-hidden': true }, '⌕'), h('input', { type: 'search', value: view.query, 'data-filter': 'search',
              'aria-label': view.tab === 'review' ? '搜索回望或来源正文' : view.tab === 'hand' ? '搜索手写笺正文' : `搜索${view.tab === 'essay' ? '随笔' : tabLabel}正文或关键词`,
              placeholder: view.tab === 'review' ? '搜回望、来源正文' : view.tab === 'hand' ? '搜手写笺正文' : '搜正文、关键词',
              ref: (element) => focusElement(element, 'search'),
              onChange: (event) => changeView({ query: event.target.value, id: null, version: null, returnReview: null }) })),
          view.tab !== 'hand' && h('details', { className: 'fy-refine', 'data-action': 'refine', open: view.filtersOpen,
            onToggle: (event) => {
              const filtersOpen = event.currentTarget.open;
              setView((previous) => previous.filtersOpen === filtersOpen ? previous : { ...previous, filtersOpen });
            } },
          h('summary', { 'data-action': 'refine-summary' }, view.tab === 'review' ? '日期与状态' : '日期筛选',
            (view.from || view.to || view.type !== 'all') && h('span', { className: 'fy-refine-active' },
              view.from && view.to && view.from > view.to ? '日期有误' : '已筛选')),
          h('div', { className: 'fy-dates' }, ['from', 'to'].map((key) => h('label', { key }, key === 'from' ? '从' : '到',
            h('input', { type: 'date', value: view[key], 'data-filter': key,
              'aria-label': key === 'from' ? '开始日期' : '结束日期', onChange: (event) => changeView({ [key]: event.target.value, id: null, version: null, returnReview: null }) })))),
          view.tab === 'review' && h('p', { className: 'fy-hint' }, '日期筛选对应来源日记。'),
          view.from && view.to && view.from > view.to && h('p', { className: 'fy-hint', role: 'status' }, '开始日期应不晚于结束日期。'),
          filters.length > 0 && h('div', { className: 'fy-chips', 'aria-label': '筛选类型' }, filters.map(([value, label]) =>
            h('button', { type: 'button', key: value, className: 'fy-chip', 'data-type': value, 'aria-pressed': view.type === value,
              onClick: () => changeView({ type: value, id: null, version: null, returnReview: null }) }, label)))),
          view.tab === 'hand' && h('p', { className: 'fy-hint' }, '原短笺没有日期，按文件倒序排列。')),
        h('div', { className: 'fy-list-meta' }, h('span', { role: 'status', 'aria-live': 'polite' }, countLabel),
          h('button', { type: 'button', className: 'fy-text-button', 'data-action': 'reset-filters', onClick: () => changeView({ ...emptyView(view.tab), focus: 'search' }) }, '重置筛选')),
        h('div', { className: 'fy-list', 'data-scroll': 'list', ref: attachList,
          onScroll: (event) => { if (event.currentTarget.clientHeight > 0) scroll.current.listTop = event.currentTarget.scrollTop; } },
          auxiliaryError ? h('div', { className: 'fy-empty' }, '暂时读不到这部分，稍后刷新。')
          : found.length ? found.map((row) => {
            const { title, preview } = entryExcerpt(currentVersion(row).text);
            return h('button', { key: row.id, type: 'button', className: 'fy-entry', 'data-entry': row.id,
            'aria-current': item?.id === row.id ? 'true' : undefined,
            ref: (element) => { if (item?.id === row.id) focusElement(element, 'list'); },
            onClick: () => changeView({ id: row.id, version: null, detail: true, returnReview: null, focus: 'title' }) },
          h('span', { className: 'fy-entry-top' }, h('span', null, view.tab === 'review' ? groupLabel(row) : dateLabel(row.date)),
            view.tab === 'review' ? h(Badge, { status: row.status, origin: row.origin })
              : ['note', 'essay'].includes(row.kind) && h(Badge, { text: row.kind === 'essay' ? '水底' : '随手记' })),
          view.tab === 'review' && h('span', { className: 'fy-entry-sources' }, `来源 ${sourceDates(row).map((date) => dateLabel(date)).join('、') || '未注明日期'}`),
          h('span', { className: 'fy-entry-title' }, title),
          preview && h('span', { className: 'fy-entry-copy' }, preview));
          })
            : h('div', { className: 'fy-empty' }, rows.length ? '没有找到这段记录。' : view.tab === 'diary' ? '还没有日记。多聊几句，我就会有东西可记。' : view.tab === 'review' ? '还没有回望草稿。' : view.tab === 'essay' ? '水底还没有随笔。' : `还没有${tabLabel}。`))),
        renderReading()),
      h('footer', { className: 'fy-bottom' }, h('p', null, '导出为 .dshpack，不含手写笺和回望草稿。'),
        d.diagnostics && h('details', { className: 'fy-diagnostics', 'data-action': 'diagnostics' }, h('summary', null, '运行诊断'),
          h('pre', null, JSON.stringify(d.diagnostics, null, 2)))));
    }

    function apply(ctx) {
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => '肥鱼日记' }, Icon));
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel));
    }
    return { name: 'feiyu-notes', inject: ['slots'], apply };
  },
});
