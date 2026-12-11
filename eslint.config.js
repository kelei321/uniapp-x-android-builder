import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'workspaces/**'] },
  ...tseslint.configs.recommended,
);
