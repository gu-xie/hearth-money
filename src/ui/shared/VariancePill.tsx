import React from "react";
import { usePrivacyBlurOptional } from "../../state/AppContext";

interface VariancePillProps {
  variancePct: number;
  forceSpike?: boolean;
  className?: string;
}

export const VariancePill: React.FC<VariancePillProps> = ({
  variancePct,
  forceSpike = false,
  className = "",
}) => {
  const blurred = usePrivacyBlurOptional();
  const rounded = Math.round(variancePct);
  let variant = "variance-flat";
  let arrow = "";

  if (forceSpike || rounded >= 25) {
    variant = "variance-spike";
    arrow = " ↑";
  } else if (rounded >= 5) {
    variant = "variance-up";
    arrow = " ↑";
  } else if (rounded <= -5) {
    variant = "variance-down";
    arrow = " ↓";
  }

  const sign = rounded > 0 ? "+" : "";
  const label = `${sign}${rounded}%${arrow}`;

  return (
    <span
      className={`variance-pill tabular-nums ${variant} ${blurred ? "privacy-blur" : ""} ${className}`.trim()}
      aria-label={blurred ? "Variance hidden by Privacy Blur" : `Variance ${label}`}
    >
      {blurred ? "••%" : label}
    </span>
  );
};
