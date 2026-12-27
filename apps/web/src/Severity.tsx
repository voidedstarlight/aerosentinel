import {
  ChevronDown,
  ChevronsDown,
  Equal,
  ChevronUp,
  ChevronsUp,
  CircleQuestionMark,
} from "lucide-react";
const icons = {
  Critical: ChevronsUp,
  High: ChevronUp,
  Moderate: Equal,
  Low: ChevronDown,
  Informational: ChevronsDown,
  Undetermined: CircleQuestionMark,
};
export const levels = Object.keys(icons);
export function Severity({
  value,
  iconOnly = false,
}: {
  value: string | null;
  iconOnly?: boolean;
}) {
  const level = levels.includes(value ?? "")
    ? (value as keyof typeof icons)
    : "Undetermined";
  const Icon = icons[level];
  return (
    <span className={"severity " + level} title={level}>
      <Icon size={17} aria-hidden />
      {!iconOnly && level}
    </span>
  );
}
