import type { ReactNode } from "react";

export function IncidentLink({
  id,
  go,
  children,
  className,
}: {
  id: number;
  go: (url: string) => void;
  children: ReactNode;
  className?: string;
}) {
  const href = "/incidents?id=" + id;
  return (
    <a
      className={className}
      href={href}
      onClick={(event) => {
        if (
          event.defaultPrevented || event.button !== 0 ||
          event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
        ) return;
        event.preventDefault();
        go(href);
      }}
    >
      {children}
    </a>
  );
}
