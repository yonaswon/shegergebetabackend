# Sheger Gebeta server

The service runs Elixir 1.18 with Erlang/OTP 27, Node.js 24 and Python 3 with pypdf 7.4.0. The desktop files in this repository are runtime dependencies for calendars, meals, printing and PDF processing. Printing on Windows stays local.

Install the runtimes in /opt/shegergebeta/runtime under elixir, otp, node and python. Create the unprivileged sheger account. Keep /var/lib/shegergebeta writable only by that account. Point /opt/shegergebeta/current at the chosen release and link its data directory to /var/lib/shegergebeta. Install the service unit and the Nginx virtual host from deploy. The host expects a valid certificate and the ACME webroot in /var/www/shegergebeta.

The backend listens on 127.0.0.1 port 4498. HTTPS serves /public/menu, /public/media/{hash}, /rpc and the static Windows update channel under /updates/desktop/stable/. Live updates use /events over WSS. The phone SMS source uses /sms-source over WSS with a device source token issued by /rpc op smsSourceRegister; its parsed data lives in data/sms.sqlite beside company.sqlite and should be included in backups. Check /public/menu and POST {"op":"configured"} to /rpc after each deployment. Use the paired Windows client for first setup. A blank database returns an empty public menu until the owner adds products.

Windows update releases are stored separately from backend releases under /opt/shegergebeta/updates/desktop/stable; create that storage once with deploy/setup-updates.sh. Publishing a Windows update from the dev PC uses desktop/publish-update.ps1 and does not restart the backend. See DEPLOYMENT.md for the signing key, rollout and recovery rules.

Keep the pairing file and company database out of source control. Provision the pairing file on authorized Windows computers through a private transfer. Android uses account sign-in. Preserve the database and pairing file on upgrades. Take a consistent SQLite backup before changing releases.
