module.exports = {
	apps: [
		{
			name: "nicanor",
			script: "dist/boot.js",
			node_args: "--env-file=.env --enable-source-maps --import ./dist/instrument.js",
			env_file: ".env",
		},
	],
};
