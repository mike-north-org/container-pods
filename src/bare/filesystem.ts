/** Node-local filesystem operations, transported as argv through the caller's executor. */
import type { Exec } from '../exec.js';
import { runBareCommand } from './command.js';

/**
 * Keep filesystem operations on the node, including lstat guards and rename(2)
 * publication. In particular, rename never interprets an existing destination
 * directory as a request to move the source inside it.
 */
const filesystem = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const [operation, root, name, ...operands] = process.argv.slice(1);
const pod = path.join(root, name);

// A missing entry and an unreadable or substituted entry are different outcomes.
function entry(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function directory(file) {
  if (!entry(file)?.isDirectory()) throw new Error('Expected a real directory: ' + file);
}

function absent(file) {
  if (entry(file)) throw new Error('Destination already exists: ' + file);
}

// Do not open foreign links, devices or pipes as state. O_NOFOLLOW also
// guards against a last-component symlink substitution at open time.
function readState(place) {
  directory(place);
  directory(path.join(place, 'workspace'));
  const file = path.join(place, 'state.json');
  const stat = entry(file);
  if (!stat?.isFile() || stat.nlink !== 1) throw new Error('Invalid bare state file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw new Error('Invalid bare state file');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Compare directory identities so aliases of the caller's paths are handled
// the same way, including on case-insensitive filesystems.
function contains(ancestor, descendant) {
  const target = fs.statSync(ancestor, { bigint: true });
  let current = fs.realpathSync.native(descendant);
  for (;;) {
    const here = fs.statSync(current, { bigint: true });
    if (here.dev === target.dev && here.ino === target.ino) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function erase(file) {
  const stat = entry(file);
  if (!stat) return;
  if (!stat.isDirectory()) {
    fs.unlinkSync(file);
    return;
  }
  // A copied mode may deny listing or unlinking children. Restore owner
  // access only on directories that are about to be deleted.
  if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(file, stat.mode | 0o700);
  for (const child of fs.readdirSync(file, { encoding: 'buffer' })) {
    eraseChild(file, child);
  }
  fs.rmdirSync(file);
}

// Retain byte-valued filenames when deleting data that is not UTF-8.
function eraseChild(parent, child) {
  erase(Buffer.concat([Buffer.from(parent), Buffer.from('/'), child]));
}

function archiveParent(archive) {
  const parent = path.dirname(archive);
  if (contains(root, parent) && !contains(parent, root)) {
    throw new Error('Archive destination is beneath a managed root entry');
  }
  return fs.realpathSync.native(parent);
}

if (!fs.statSync(root).isDirectory()) throw new Error('Invalid bare root');
switch (operation) {
  case 'read':
    // A case-insensitive host can resolve an operand with a different spelling
    // to an existing pod. Only the name actually present in inventory is valid.
    if (entry(pod) && fs.readdirSync(root).includes(name)) {
      process.stdout.write(JSON.stringify(readState(pod)));
    }
    break;
  case 'list':
    process.stdout.write(JSON.stringify(
      fs.readdirSync(root, { withFileTypes: true }).filter((file) => file.isDirectory()).map((file) => file.name),
    ));
    break;
  case 'stage-pod': {
    absent(pod);
    const [image] = operands;
    if (image) {
      directory(image);
      if (contains(image, root)) throw new Error('Image contains the bare root');
    }
    process.stdout.write(JSON.stringify(fs.mkdtempSync(path.join(root, '.' + name + '-'))));
    break;
  }
  case 'copy': {
    const [stage, image] = operands;
    fs.cpSync(image, path.join(stage, 'workspace'), {
      recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false,
    });
    break;
  }
  case 'read-stage': {
    const [stage] = operands;
    const files = fs.readdirSync(stage).sort();
    if (files.length !== 2 || files[0] !== 'state.json' || files[1] !== 'workspace') {
      throw new Error('Invalid bare archive layout');
    }
    process.stdout.write(readState(stage));
    break;
  }
  case 'write': {
    const [place] = operands;
    directory(place);
    const temp = path.join(place, '.state-' + randomUUID());
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, fs.readFileSync(0));
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, path.join(place, 'state.json'));
    } finally {
      if (entry(temp)) fs.unlinkSync(temp);
    }
    break;
  }
  case 'publish-pod':
    absent(pod);
    fs.renameSync(operands[0], pod);
    break;
  case 'stage-archive': {
    const [archive] = operands;
    const parent = archiveParent(archive);
    const stage = path.join(parent, '.container-pods-export-' + randomUUID());
    fs.closeSync(fs.openSync(stage, 'wx', 0o600));
    process.stdout.write(JSON.stringify(stage));
    break;
  }
  case 'publish-archive': {
    const [stage, archive] = operands;
    const parent = archiveParent(archive);
    fs.renameSync(stage, path.join(parent, path.basename(archive)));
    break;
  }
  case 'remove':
    erase(operands[0]);
    break;
  default:
    throw new Error('Unknown bare filesystem operation');
}
`;

/** Bind the filesystem protocol to the caller's executor and chosen root. */
export function bareFilesystem(exec: Exec, root: string) {
  return async (
    operation: string,
    name: string,
    operands: readonly string[] = [],
    stdin?: string,
  ): Promise<string> => {
    const result = await runBareCommand(exec, {
      command: 'node',
      args: ['-e', filesystem, '--', operation, root, name, ...operands],
      stdin,
    });
    return result.stdout;
  };
}
