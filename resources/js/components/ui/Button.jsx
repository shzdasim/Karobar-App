import React from "react";

const VARIANT_CLASS = {
  primary: "ui-btn-primary",
  secondary: "ui-btn-secondary",
  tertiary: "ui-btn-tertiary",
  action: "ui-btn-action",
};

const SIZE_CLASS = {
  xs: "ui-btn-xs",
  sm: "ui-btn-sm",
  md: "ui-btn-md",
  lg: "ui-btn-lg",
  pos: "ui-btn-pos",
};

/**
 * Unified Theme 1 Button primitive (docs/design.md Sections 11–13).
 *
 * @param {object} props
 * @param {"primary"|"secondary"|"tertiary"|"action"} [props.variant="secondary"]
 * @param {"neutral"|"info"|"success"|"warning"|"danger"} [props.intent="neutral"]
 * @param {"ghost"|"hover-only"|"soft"|"solid"} [props.emphasis="ghost"]
 * @param {"xs"|"sm"|"md"|"lg"|"pos"} [props.size="md"]
 * @param {boolean} [props.iconOnly=false]
 * @param {boolean} [props.loading=false]
 * @param {boolean} [props.pressed]
 * @param {string} [props.tooltipWhenDisabled]
 */
export const Button = React.forwardRef(function Button(
  {
    variant = "secondary",
    intent = "neutral",
    emphasis = "ghost",
    size = "md",
    iconOnly = false,
    loading = false,
    disabled = false,
    pressed,
    tooltipWhenDisabled,
    title,
    "aria-label": ariaLabel,
    type = "button",
    className = "",
    children,
    ...rest
  },
  ref
) {
  const isDisabled = disabled || loading;
  const variantCls = VARIANT_CLASS[variant] || VARIANT_CLASS.secondary;
  const sizeCls = SIZE_CLASS[size] || SIZE_CLASS.md;
  const intentCls = variant === "action" || emphasis === "solid" ? `ui-intent-${intent}` : "";
  const emphasisCls = variant === "action" ? `ui-emphasis-${emphasis}` : "";

  const btn = (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      title={title}
      aria-label={ariaLabel || (iconOnly ? title : undefined)}
      aria-busy={loading || undefined}
      aria-pressed={typeof pressed === "boolean" ? pressed : undefined}
      className={[
        "ui-btn",
        variantCls,
        sizeCls,
        intentCls,
        emphasisCls,
        iconOnly ? "ui-btn-icon-only" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      {loading && (
        <span
          className="ui-btn-spinner animate-spin"
          aria-hidden="true"
        />
      )}
      {children}
    </button>
  );

  if (isDisabled && tooltipWhenDisabled) {
    return (
      <span
        tabIndex={0}
        title={tooltipWhenDisabled}
        className="inline-flex cursor-not-allowed"
      >
        {btn}
      </span>
    );
  }

  return btn;
});

export default Button;
