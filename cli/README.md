# libershare-cli

`libershare-cli` sends commands to a running LiberShare backend over its WebSocket API and prints the answers. It downloads and shares nothing itself: closing it does not stop a download.

- [Running it](#running-it)
- [Address and token](#address-and-token)
- [From a directory to a download](#from-a-directory-to-a-download)
- [Commands](#commands)
- [Scripts](#scripts)
- [Interactive console](#interactive-console)
- [Development](#development)

## Running it

The backend has to run with `--port` and a token, see [INSTALL.md](../INSTALL.md). The one bundled in the desktop application opens no API port and cannot be reached.

From the sources, with [Bun](https://bun.sh):

```sh
backend/libershare-cli.sh lish list      # Linux, macOS and Git Bash
backend\libershare-cli.bat lish list     # Windows
```

As a single file that needs neither Bun nor the repository, `cli/build/libershare-cli` (`.exe` on Windows):

```sh
cd cli
./build.sh                               # build.bat on Windows
```

The Docker image of the backend contains it, with the address and the token already set:

```sh
docker compose exec backend libershare-cli lish list
```

On Linux and macOS, `man ./cli/libershare-cli.1` opens the manual page.

## Address and token

| What    | Taken from, in this order                                            |
| ------- | -------------------------------------------------------------------- |
| Address | `--url`, the variable `LISH_URL`, `ws://localhost:1158`              |
| Token   | `?token=` in that address, the variable `LISH_TOKEN`                 |

```sh
export LISH_TOKEN=...                    # the token the backend was started with
libershare-cli --url ws://localhost:1158 node info
```

The token is replaced by `***` wherever the output would contain it. In the answers of the backend, one shorter than 8 characters is replaced only where it stands as `token=` in an address, because the same characters occur in IDs and paths. A token in `--url` stays in the history of the shell, `LISH_TOKEN` read from a file does not. A `.env` file in the current directory is not read.

## From a directory to a download

On the machine that has the data, make a network file with the address of a node others can reach, join the network, and describe and share the data:

```sh
libershare-cli node info                 # the peer ID and the addresses of this node
libershare-cli network create --name Films --bootstrap /ip4/192.0.2.10/tcp/9090/p2p/<peer-id> --output /srv/films.lishnet
libershare-cli network import /srv/films.lishnet
libershare-cli lish create --input /srv/film --name Film --output /srv/film.lish --add-to-sharing --sign
libershare-cli share list
```

On the other machine, with both files copied there:

```sh
libershare-cli network import /srv/films.lishnet
libershare-cli network peers
libershare-cli download start /srv/film.lish --watch
```

`network create` writes its file where the tool runs. Every other path is read and written by the backend on its own machine, and a relative one starts in the working directory of the backend. Only `datasets.import` of the console completes a relative path with the directory the tool runs in.

`--sign` publicly links the LISH to the peer ID of the node. Without it the other side has to add `--accept-unverified`.

## Commands

`libershare-cli <command> --help` says more about each of them. `<lish>` and `<network>` stand for an ID or the start of one, when no other ID begins the same way. An argument that starts with a dash goes after `--`.

These options are taken before a command and after it. `network create` needs no backend and takes only the last two after its name:

| Option              | Meaning                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--url <url>`       | Address of the backend                                                                                              |
| `--timeout-ms <ms>` | Give up on a request the backend has not answered for this long, 60000 when not given                               |
| `--json`            | Print the answer of the backend as JSON; not for `console`, `lish create` and `network create`                      |
| `--help`, `-h`      | Show help                                                                                                           |
| `--version`         | Show the version                                                                                                    |

### LISHs

| Command                                | What it does                                                                | Options                                                             |
| -------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `lish list`                            | List the LISHs with their progress and state                                | `--sort created\|name\|size\|files`, `--desc`, `--check-disk`       |
| `lish show <lish>`                     | Show one LISH and how much of it is here                                    | `--files`                                                           |
| `lish create --input <path>`           | Describe a file or a directory; needs `--output`, `--add-to-sharing` or both | see below                                                           |
| `lish import <lish-file-or-url>`       | Add a LISH whose data is already on the disk                                | `--to`, `--share`, `--no-share`, `--overwrite`, `--accept-unverified` |
| `lish export <lish> <file>`            | Write the LISH file                                                         | `--minify`, `--compress`                                            |
| `lish verify [lish]`                   | Queue a check of the data, of one LISH or of all                            | `--stop`                                                            |
| `lish delete <lish-id>`                | Forget a LISH and leave its data; takes the whole ID only                   | `--data` deletes the data too, `--only-data` keeps the LISH, and a download that is on begins anew |

Options of `lish create`:

| Option                                           | Meaning                                                                                                                                              |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--input <path>`                                 | File or directory to describe                                                                                                                        |
| `--output <path>`                                | LISH file to write; an existing directory gets a file named after the LISH ID                                                                        |
| `--add-to-sharing`                               | Keep the LISH in the backend and share it                                                                                                            |
| `--name <text>`, `--description <text>`          | Name and description of the LISH                                                                                                                     |
| `--chunk <size>`                                 | Chunk size, 1M when not given; bytes or `K`, `M`, `G`, `T`                                                                                           |
| `--algo <algorithm>`                             | `sha256` (default), `sha384`, `sha512`, `sha512-256`, `sha3-256`, `sha3-384`, `sha3-512`, `blake2b256`, `blake2b512`, `blake2s256`                   |
| `--threads <number>`                             | Worker threads; 0, the default, goes by the CPU cores                                                                                                |
| `--sign`                                         | Sign with the identity of the node                                                                                                                   |
| `--minify-json`                                  | Write the JSON on one line                                                                                                                           |
| `--compress`, `--compression gzip\|brotli\|zstd` | Compress the file; a name that ends with `.gz`, `.br` or `.zst` asks for it too                                                                      |
| `--url <url>`, `--timeout-ms <ms>`               | As above, but the limit is 3600000 and counts from the last progress                                                                                 |

### Downloads

| Command                             | What it does                                                            | Options                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `download start <lish-file-or-url>` | Add a LISH and download it                                              | `--to`, `--share`, `--no-share`, `--overwrite`, `--accept-unverified`, `--watch` |
| `download pause <lish>`             | Pause a download                                                        |                                                                                  |
| `download resume <lish>`            | Resume a download                                                       | `--overwrite`                                                                    |
| `download list`                     | List the downloads that have not ended, and what each is doing          | `--check-disk`                                                                   |
| `download watch [lish]`             | Report one download, or all of them, until the data is in its place     |                                                                                  |

Options of `download start` and `lish import`:

| Option                  | Meaning                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `--to <directory>`      | Where the directory of the LISH will be, or is (`lish import`); `storage.downloadPath` if not given |
| `--share`, `--no-share` | Share the LISH or not, whatever the settings say                                                    |
| `--overwrite`           | Replace a LISH with the same ID that the backend already keeps                                      |
| `--accept-unverified`   | Add a LISH that is not signed or whose signature does not hold                                      |
| `--watch`               | Only `download start`: stay and report as `download watch` does                                     |

The lists say what the last verification found. With `--check-disk` the backend also looks whether the files are there in their size, and a LISH that lacks one shows as `incomplete`. That takes long with many files, above all on a hard disk or a network drive.

With `--overwrite`, the data of the LISH may be downloaded again or written over, so move away changed files you want to keep. To get back files that are missing, use `download resume`: it downloads only those.

Whole data are not moved over a directory that is already in their place: they stay in the temporary directory, and the LISH shows the error `LISH_ALREADY_EXISTS`. Move away what is there, then run `download resume`.

`download resume` is refused when a file on the disk has another size than the LISH lists, because the download may write over it. One that runs, or waits for a network, may do so without a resume: `download pause` keeps the file then. It is also refused when a file or a folder cannot be looked at. Move away what you want to keep, or give `--overwrite`: the backend then verifies the data and downloads what does not match. A file changed without changing its size is not noticed. After the error `LISH_UNSAFE_PATH`, when something else had the place of a file or a folder, `download resume` always has the data verified first.

### Sharing

| Command               | What it does                                                              |
| --------------------- | ------------------------------------------------------------------------- |
| `share list`          | List what is shared, with the speed and the peers of what is being sent   |
| `share pause <lish>`  | Stop offering a LISH to other peers                                       |
| `share resume <lish>` | Offer it again                                                            |

### Networks

| Command                                                 | What it does                                           | Options                                                 |
| ------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------- |
| `network list`                                          | List the networks the node knows                       |                                                         |
| `network show <network>`                                | Show the bootstrap peers and the number of peers       |                                                         |
| `network create --name <text> --bootstrap <multiaddr>`  | Write a network file; needs no backend                 | `--description <text>`, `--output <path>`               |
| `network import <file>`                                 | Add the networks of a file and join them               | `--disabled` does not join them, `--overwrite` replaces |
| `network export <network> <file>`                       | Write the network file                                 | `--minify`, `--compress`                                |
| `network enable <network>`                              | Join a network                                         |                                                         |
| `network disable <network>`                             | Leave a network and keep it for later                  |                                                         |
| `network delete <network-id>`                           | Leave a network and forget it; takes the whole ID only |                                                         |
| `network peers [network]`                               | List the connected peers                               |                                                         |

`--bootstrap` can be given more than once. In `--output`, `[UUID]` stands for the ID of the network and `[NAME]` for its name; without it the file is `[NAME].lishnet`.

### Node, settings and the rest

| Command                         | What it does                                                          |
| ------------------------------- | --------------------------------------------------------------------- |
| `node info`                     | Show the peer ID and the addresses the node listens on                |
| `node connect <multiaddr>`      | Dial a peer                                                           |
| `settings list`                 | List every setting with its value                                     |
| `settings get <path>`           | Print one setting or a group, such as `storage`                       |
| `settings set <path> <value>`   | Change one setting; the value is JSON, anything else is taken as text |
| `call <method> [params-json]`   | Call any method of the API and print its answer as JSON               |
| `console`                       | Start the [interactive console](#interactive-console)                 |
| `help [command]`                | Show the help of a command                                            |

How the quotes of JSON are typed depends on the shell:

| Shell                                  | The parameters of `call lishs.get` |
| -------------------------------------- | ---------------------------------- |
| Linux, macOS, PowerShell 7.3 and newer | `'{"lishID":"..."}'`               |
| cmd                                    | `"{\"lishID\":\"...\"}"`           |
| Windows PowerShell                     | `'{ \"lishID\":\"...\" }'`         |

Windows PowerShell splits a value at its spaces unless there is a space outside the double quotes too, as after `{` here.

## Scripts

| Exit code | Meaning                                                                             |
| --------- | ----------------------------------------------------------------------------------- |
| 0         | The command did what it was asked; a watched download is whole and in its place     |
| 1         | It failed, and the reason is on the error output; or a watched download was paused, deleted or stopped, or its data was not moved, and the last line about it says why |
| 130       | `download watch`, `download start --watch`, `lish create` or `console` was ended with Ctrl+C |
| 141       | Nobody read the reports of a watched download any more, as behind `head -n 1`; how the download ends is not known |

`--json` prints one document. `download watch` and `download start --watch` print one line of JSON for every report instead.

```sh
# the IDs of the LISHs that are not whole
libershare-cli --json lish list --check-disk | jq -r '.items[] | select(.verifiedChunks < .totalChunks or .diskFault) | .id'

# tell somebody how one download ended; without a LISH every download that is on is watched, also one whose data could not be moved
if libershare-cli download watch "$LISH_ID"; then notify-send "Download complete"; else notify-send "Download failed"; fi
```

## Interactive console

`libershare-cli console` takes one command a line, `help` lists them and `quit` leaves once the running ones have ended. Its commands are named after the API: `lishnets.*`, `lishs.*`, `datasets.*`, `fs.*` and `download`. The `fs` commands work with the files of the machine the backend runs on:

```
lishnets.status
fs.list /srv
datasets.import /srv/film
download --accept-unverified /srv/film.lish
quit
```

## Development

```sh
cd cli
bun install
bun run typecheck
bun test
```

A new command goes into `commands/` and `commands.ts`. The tests fail until the manual page `libershare-cli.1` and this file name it with all its options.
