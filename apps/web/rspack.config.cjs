const path = require("node:path");
const { HtmlRspackPlugin, CopyRspackPlugin } = require("@rspack/core");
const pages = require("./src/pages.json");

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
  module: {
    rules: [
      {
        test: /\.(svg|png)$/,
        type: "asset/resource",
        generator: { filename: "assets/[name][ext]" },
      },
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
  plugins: [
    new CopyRspackPlugin({ patterns: [{ from: "src/assets", to: "assets" }] }),
    new HtmlRspackPlugin({ template: "./index.html" }),
    ...Object.keys(pages).map(
      (page) =>
        new HtmlRspackPlugin({
          template: "./index.html",
          filename: `${page}/index.html`,
        }),
    ),
  ],
};
