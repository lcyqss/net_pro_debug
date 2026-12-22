/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,ts}'],
  theme: {
    extend: {
      // 颜色全部来自 CSS 变量（见 style.css），深色/浅色由 prefers-color-scheme 决定。
      // 组件里只写语义名，不出现任何颜色字面量。
      colors: {
        base: 'rgb(var(--bg-base) / <alpha-value>)',
        raised: 'rgb(var(--bg-raised) / <alpha-value>)',
        inset: 'rgb(var(--bg-inset) / <alpha-value>)',
        line: 'rgb(var(--border) / <alpha-value>)',
        fg: {
          1: 'rgb(var(--text-1) / <alpha-value>)',
          2: 'rgb(var(--text-2) / <alpha-value>)',
          3: 'rgb(var(--text-3) / <alpha-value>)',
        },
        accent: 'rgb(var(--accent) / <alpha-value>)',
        'on-accent': 'rgb(var(--on-accent) / <alpha-value>)',
        success: 'rgb(var(--success) / <alpha-value>)',
        danger: 'rgb(var(--danger) / <alpha-value>)',
        warning: 'rgb(var(--warning) / <alpha-value>)',
      },
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      fontSize: {
        // 三档字号：正文 13 / 等宽与次要 12 / 标签 11
        base: ['13px', '1.5'],
        sm: ['12px', '1.5'],
        xs: ['11px', '1.4'],
      },
      spacing: {
        // 4 的倍数，名字更直观
        gutter: '12px',
      },
      borderRadius: {
        DEFAULT: '6px',
        md: '6px',
        lg: '8px',
      },
    },
  },
  plugins: [],
};
