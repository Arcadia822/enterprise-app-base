import { createHash } from 'node:crypto';
import { plugin } from 'bun';

/**
 * Bun 1.4.x returns `{}` for `*.module.css` imports under `bun test`.
 * Register a scoped-class-name Proxy so SSR/DOM tests observe deterministic
 * CSS module class names (e.g. `badge_a1b2c3`) matching Vite's hashing format.
 */
plugin({
  name: 'css-modules-identity-proxy',
  setup(build) {
    build.onLoad({ filter: /\.module\.css$/ }, (args) => {
      const hash = createHash('sha256').update(args.path).digest('hex').slice(0, 6);
      return {
        contents: `const styles = new Proxy({}, {
  get(_target, prop) {
    if (typeof prop !== 'string' || prop === '__esModule' || prop === 'then' || prop === 'default') {
      return undefined;
    }
    return \`\${prop}_${hash}\`;
  },
});
export default styles;
`,
        loader: 'js',
      };
    });
  },
});
