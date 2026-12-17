import React from "react";
import useModalFocusTrap from "@/hooks/useModalFocusTrap.js";

// Drop-in backdrop for inline modals: gives them the shared dialog
// semantics + focus trap + Esc-to-close + focus restore without
// restructuring the modal's contents.
//
//   {open && (
//     <ModalTrap onClose={() => setOpen(false)} label="Add booker"
//       className="fixed inset-0 z-50 flex …">
//       …existing panel…
//     </ModalTrap>
//   )}
export default function ModalTrap({ onClose, label, className, children, ...props }) {
  const modalRef = useModalFocusTrap({ isOpen: true, onClose });
  return (
    <div
      ref={modalRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className={className}
      {...props}
    >
      {children}
    </div>
  );
}
