- **Fixed: `ctf-setup.sh wizard --out <file>` starts the containers with that
  file (#1017).** It started them with `.env`'s settings, or not at all when
  there was no `.env`. The command it prints now names the file too.
