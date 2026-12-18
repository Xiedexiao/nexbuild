import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

/** 合并 Tailwind 类名并消解冲突（Shadcn 组件统一入口）。 */
export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}
