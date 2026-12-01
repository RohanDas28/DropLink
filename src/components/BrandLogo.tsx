import Image from "next/image";
import logoMark from "../../public/brand/droplink-logo-mark.png";

type BrandLogoSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_CLASSES: Record<BrandLogoSize, string> = {
  xs: "h-4 w-4 rounded-[5px]",
  sm: "h-7 w-7 rounded-lg",
  md: "h-9 w-9 rounded-xl",
  lg: "h-12 w-12 rounded-2xl",
  xl: "h-16 w-16 rounded-2xl",
};

const PIXEL_SIZES: Record<BrandLogoSize, number> = {
  xs: 16,
  sm: 28,
  md: 36,
  lg: 48,
  xl: 64,
};

export function BrandLogo({
  size = "md",
  className = "",
  priority = false,
  alt = "DropLink logo",
}: {
  size?: BrandLogoSize;
  className?: string;
  priority?: boolean;
  alt?: string;
}) {
  const px = PIXEL_SIZES[size];
  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden shadow-md shadow-emerald-500/20 ring-1 ring-emerald-400/20 ${SIZE_CLASSES[size]} ${className}`}
    >
      <Image
        src={logoMark}
        alt={alt}
        width={px}
        height={px}
        priority={priority}
        className="h-full w-full object-cover"
      />
    </span>
  );
}
