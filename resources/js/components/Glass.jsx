import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";

// Compatibility wrappers delegating to Graphite Signal <Card> and <Button> primitives
export function GlassCard({ className = "", children, ...props }) {
  return (
    <Card variant="standard" className={["g-card", className].join(" ")} {...props}>
      {children}
    </Card>
  );
}

export function GlassSectionHeader({ title, right = null, className = "" }) {
  return (
    <div className={["g-section-header", className].join(" ")}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {right}
      </div>
    </div>
  );
}

export function GlassToolbar({ children, className = "" }) {
  return <div className={["g-toolbar", className].join(" ")}>{children}</div>;
}

export function GlassInput({ className = "", ...props }) {
  return <input {...props} className={["g-input", className].join(" ")} />;
}

export function GlassBtn({ className = "", variant = "ghost", ...props }) {
  const mapped =
    variant === "primary"
      ? { variant: "primary", size: "md" }
      : variant === "chip"
        ? { variant: "secondary", size: "sm" }
        : { variant: "tertiary", size: "sm" };

  return (
    <Button
      {...mapped}
      {...props}
      className={[
        variant === "primary"
          ? "g-btn-primary"
          : variant === "chip"
            ? "g-btn-chip"
            : "g-btn-ghost",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    />
  );
}
