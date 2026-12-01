// pm2 process definition for the quote server.
//
// interpreter: the deploy script passes the Node binary that matches .nvmrc in
// WISDOM_NODE, so the app runs on the same Node version its dependencies were
// installed with (better-sqlite3 is a native module built for one Node ABI).
// Without it, pm2 uses whatever `node` its daemon has on PATH.
module.exports = {
	apps: [
		{
			name: 'Wisdom Document Quotes Server',
			cwd: __dirname,
			script: 'dist/index.js',
			interpreter: process.env.WISDOM_NODE || 'node',
			log_date_format: 'YYYY-MM-DD HH:mm Z',
			error_file: '/var/log/wisdom/err.log',
			out_file: '/var/log/wisdom/out.log',
		},
	],
};
