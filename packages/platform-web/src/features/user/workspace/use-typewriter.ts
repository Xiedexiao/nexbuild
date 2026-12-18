// 流式平滑器：SSE delta 常以整句/整段批量到达（worker 100ms 聚合），直接渲染会"整块跳字"。
// 这里用 rAF 以自适应字符速率把显示长度追平目标长度，呈现主流 AI 工具的逐字流式观感；
// 定稿（active=false）立即显示全文，保证最终内容完整正确。跟随系统"减少动效"偏好。
import { useEffect, useRef, useState } from "react";

export function useTypewriter(target: string, active: boolean): string {
	const [reduceMotion] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
	const [shown, setShown] = useState(() => (active ? 0 : target.length));
	const shownRef = useRef(shown);
	const targetRef = useRef(target);
	targetRef.current = target;

	useEffect(() => {
		if (!active || reduceMotion) {
			shownRef.current = targetRef.current.length;
			setShown(shownRef.current);
			return;
		}
		let raf = 0;
		let last = performance.now();
		const tick = (now: number) => {
			const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
			last = now;
			const total = targetRef.current.length;
			if (shownRef.current > total) shownRef.current = total;
			const backlog = total - shownRef.current;
			if (backlog > 0) {
				// 基础 ~48 字/秒的打字观感；积压越大追得越快（上限 ~2400 字/秒），落后控制在 ~1 秒内。
				const speed = Math.max(48, Math.min(2400, backlog * 4));
				shownRef.current = Math.min(total, shownRef.current + Math.max(1, Math.round(speed * dt)));
				setShown(shownRef.current);
			}
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(raf);
	}, [active, reduceMotion]);

	if (!active || reduceMotion) return target;
	return target.slice(0, shown);
}
