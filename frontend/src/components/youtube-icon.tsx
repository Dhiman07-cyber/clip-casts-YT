import { cn } from "@/lib/utils";

export type YouTubeIconVariant = "red" | "white" | "almostblack";

export const YOUTUBE_URL = "https://www.youtube.com/";
export const YOUTUBE_ICON_MIN_SIZE = 100;

export function YouTubeIcon({
  size,
  variant = "red",
  href = YOUTUBE_URL,
  label = "YouTube",
  labelled = false,
  className,
}: {
  size?: number;
  variant?: YouTubeIconVariant;
  href?: string | null;
  label?: string;
  labelled?: boolean;
  className?: string;
}) {
  if (size === undefined || size < YOUTUBE_ICON_MIN_SIZE) {
    if (labelled) return null;
    const nameClass = cn("shrink-0 whitespace-nowrap font-medium", className);
    if (href === null) {
      return <span data-youtube-name="" className={nameClass}>YouTube</span>;
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={label}
        data-youtube-name=""
        className={cn(nameClass, "underline-offset-4 hover:underline")}
      >
        YouTube
      </a>
    );
  }

  const height = size;
  const width = Math.round((height * 28) / 20);
  const bg = variant === "red" ? "#FF0000" : variant === "white" ? "#FFFFFF" : "#212121";
  const fg = variant === "white" ? "#212121" : "#FFFFFF";
  const icon = (
    <svg
      role="img"
      aria-label={label}
      data-youtube-icon={variant}
      viewBox="0 0 28 20"
      width={width}
      height={height}
      className="block max-w-none select-none"
      style={{ width, height }}
    >
      <rect width="28" height="20" rx="5" fill={bg} />
      <polygon points="11,6 19,10 11,14" fill={fg} />
    </svg>
  );

  if (href === null) {
    return (
      <span className={cn("inline-flex shrink-0", className)} style={{ width, height }}>
        {icon}
      </span>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      className={cn("inline-flex shrink-0", className)}
      style={{ width, height }}
    >
      {icon}
    </a>
  );
}

export function youtubeLayoutClass(className: string | undefined) {
  return className
    ?.split(/\s+/)
    .filter((token) => token && !/^(sm:|md:|lg:)?(size|h|w)-/.test(token))
    .join(" ");
}
