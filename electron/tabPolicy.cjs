'use strict';

// Perf Batch 5 (audit M11/M15): every Electron tab is a full SPA
// renderer (its own pollers, GuideBot, shell) and tabs were
// unlimited — a window.open loop or a day of Ctrl+T could bury a
// low-RAM shop PC. Cap tabs at a generous limit with a plain
// message; never close or discard an existing tab to make room
// (unsaved work is never lost — discarding hidden tabs is staged
// separately, see the Batch 5 report: a discarded tab loses
// scroll/non-registered form state and stops its alert pollers,
// which is a behaviour change, not a pure optimisation).

const MAX_TABS = 12;

function canOpenTab(currentTabCount, maxTabs = MAX_TABS) {
  return Number(currentTabCount || 0) < maxTabs;
}

function tabCapMessage(maxTabs = MAX_TABS) {
  return {
    title: 'Too many tabs open',
    message: `You already have ${maxTabs} tabs open.`,
    detail: 'Close a tab you are not using, then try again. '
      + 'Nothing was closed for you, so no unsaved work is lost.',
  };
}

module.exports = { MAX_TABS, canOpenTab, tabCapMessage };
