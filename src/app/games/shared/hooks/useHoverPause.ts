"use client";

import { useMemo, useRef, type FocusEvent } from "react";

/** Holds the round's auto-advance countdown while the pointer or keyboard focus is inside the element. */
export function useHoverPause() {
    const pausedRef = useRef(false);
    const pauseHandlers = useMemo(
        () => ({
            onMouseEnter: () => {
                pausedRef.current = true;
            },
            onMouseLeave: () => {
                pausedRef.current = false;
            },
            onFocusCapture: () => {
                pausedRef.current = true;
            },
            onBlurCapture: (event: FocusEvent<HTMLElement>) => {
                if (!event.currentTarget.contains(event.relatedTarget)) pausedRef.current = false;
            },
        }),
        [],
    );
    return { pausedRef, pauseHandlers };
}
