import React from "react";

const VARIANT_CLASS = {
  standard: "ui-card ui-card-standard",
  elevated: "ui-card ui-card-elevated",
  interactive: "ui-card ui-card-interactive",
  kpi: "ui-card ui-card-kpi",
};

/**
 * Unified Theme 1 Card primitive (docs/design.md Section 16).
 *
 * @param {object} props
 * @param {"standard"|"elevated"|"interactive"|"kpi"} [props.variant="standard"]
 * @param {boolean} [props.noPadding=false]
 */
export const Card = React.forwardRef(function Card(
  { variant = "standard", noPadding = false, className = "", children, ...rest },
  ref
) {
  const variantCls = VARIANT_CLASS[variant] || VARIANT_CLASS.standard;
  return (
    <div
      ref={ref}
      className={[variantCls, noPadding ? "p-0" : "", className]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      {children}
    </div>
  );
});

export default Card;
