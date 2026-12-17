import { useCallback } from "react";
import { handleRovingKey } from "@/utils/keyboardNav.js";

// Shared tablist behaviour: ←/→/Home/End move between tabs (selection
// follows focus), only the active tab is in the Tab order, and the
// focused tab is scrolled into view inside an overflowing tab bar.
//
// Usage:
//   const { tabListProps, tabProps } = useRovingTabs();
//   <div role="tablist" {...tabListProps} className="overflow-x-auto …">
//     <button role="tab" aria-selected={active} {...tabProps(active)} …>
export default function useRovingTabs() {
  const onKeyDown = useCallback((e) => {
    const list = e.currentTarget;
    const tabs = [...list.querySelectorAll('[role="tab"]:not([disabled])')];
    handleRovingKey(e, tabs, { orientation: "horizontal", activate: true });
  }, []);

  const tabProps = useCallback(
    (isActive) => ({ tabIndex: isActive ? 0 : -1 }),
    []
  );

  return { tabListProps: { onKeyDown }, tabProps };
}
