const { ReactRefreshRspackPlugin } = require("@rspack/plugin-react-refresh");
const config = require("./rspack.config.cjs");

const swc = config.module.rules.find(
  (rule) => rule.loader === "builtin:swc-loader",
);
Object.assign(swc.options.jsc.transform.react, {
  development: true,
  refresh: true,
});

module.exports = {
  ...config,
  mode: "development",
  devtool: "eval-cheap-module-source-map",
  plugins: [...config.plugins, new ReactRefreshRspackPlugin()],
  devServer: {
    host: "127.0.0.1",
    port: 8080,
    hot: true,
    historyApiFallback: true,
    proxy: [
      {
        context: ["/api", "/media/view/", "/mqtt-ca.crt"],
        target: "https://127.0.0.1:1833",
        secure: false, // Local generated certificate only.
        ws: true,
      },
    ],
  },
};
