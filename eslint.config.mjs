import next from "eslint-config-next";

// eslint-config-next v16 ships a native flat config (Linter.Config[]),
// so it is spread directly — no FlatCompat shim needed.
const eslintConfig = [
  ...next,
  {
    ignores: [".next/**", "node_modules/**"],
  },
];

export default eslintConfig;
