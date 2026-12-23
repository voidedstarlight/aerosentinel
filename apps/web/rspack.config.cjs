const path = require("node:path");
const { HtmlRspackPlugin } = require("@rspack/core");

module.exports = {
  mode: "production",
  devtool: false,
  entry: { index: "./src/main.tsx" },
  output: {
    path: path.resolve(__dirname, "../../dist/manager/public"),
    publicPath: "/",
    filename: "assets/[name]-[contenthash:8].js",
    cssFilename: "assets/[name]-[contenthash:8].css",
    clean: true,
  },
  resolve: { extensions: [".tsx", ".ts", "..."] },
  experiments: { css: true },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        loader: "builtin:swc-loader",
        options: {
          jsc: {
            parser: { syntax: "typescript", tsx: true },
            transform: { react: { runtime: "automatic" } },
            target: "es2022",
          },
        },
      },
      { test: /\.css$/, type: "css" },
    ],
  },
  plugins: [new HtmlRspackPlugin({ template: "./index.html" })],
};
