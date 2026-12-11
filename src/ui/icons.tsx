import type { SVGProps } from 'react';

const paths = {
  spark: 'm12 3 2.8 6.2L21 12l-6.2 2.8L12 21l-2.8-6.2L3 12l6.2-2.8L12 3Z',
  arrow: 'M12 19V5m-6 6 6-6 6 6',
  down: 'M12 5v14m6-6-6 6-6-6',
  stop: 'M6 6h12v12H6z',
  plus: 'M12 5v14M5 12h14',
  close: 'm6 6 12 12M6 18 18 6',
  check: 'm5 12 4 4L19 6',
  plug: 'M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4',
  externalArrow: 'M6 18 18 6M7 6h11v11',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6Zm0 0v6h6M8 13h8M8 17h5',
  edit: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4m14-7-5-5-5 5m5-5v12',
  play: 'M8 5.5v13l10.5-6.5L8 5.5Z',
  tool: 'M14.5 6.3a5 5 0 0 0-6.8 6.8l-5 5a2.1 2.1 0 0 0 3 3l5-5a5 5 0 0 0 6.8-6.8l-3 3-3-3 3-3Z',
  chevron: 'm9 5 7 7-7 7',
  copy: 'M9 9h11v11H9zM15 5V3H3v12h2',
  clock: 'M12 6v6l4 2m6-2a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  toc: 'M4 6h16M4 12h10M4 18h14',
  spinner: 'M21 12a9 9 0 1 1-6.22-8.56',
  alert: 'M12 8v5m0 4h.01M10.3 3.9 2.5 17.4A2 2 0 0 0 4.2 20h15.6a2 2 0 0 0 1.7-2.6L13.7 3.9a2 2 0 0 0-3.4 0Z',
  terminal: 'm5 8 4 4-4 4m6 0h8M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z',
  key: 'M14.5 9.5a3.5 3.5 0 1 0-3.4 4.3L4 21v-3h3v-3h3l1.3-1.3a3.5 3.5 0 0 0 3.2-4.2ZM16 7.5h.01',
} as const;

export function Icon({ name, ...props }: SVGProps<SVGSVGElement> & { name: keyof typeof paths }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}><path d={paths[name]} /></svg>;
}
