import { useEffect, useLayoutEffect } from 'react';

// Scroll and input measurements must precede browser paint. There is no layout on the server.
export const useBrowserLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect;
