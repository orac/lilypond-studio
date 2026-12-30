import * as fs from 'fs';
import * as path from 'path';

/**
 * Finds the file that running a command would execute.
 *
 * For when the location matters as well as the ability to run it, such as finding other files installed alongside. Symlinks are not followed, because some programs behave differently according to the name they're run by.
 *
 * @param command A bare name to be looked up on PATH, or a path to an executable. On Windows, `.exe` may be omitted from either.
 * @returns An absolute path
 * @throws Error if there is no such executable
 */
export function findExecutable(command: string): string {
	const isBareName = path.basename(command) === command;
	const directories = isBareName ? (process.env.PATH ?? '').split(path.delimiter).filter(dir => dir.length > 0) : ['.'];

	for (const directory of directories) {
		for (const fileName of possibleFileNames(command)) {
			const candidate = path.resolve(directory, fileName);
			if (isExecutableFile(candidate)) {
				return candidate;
			}
		}
	}

	throw new Error(isBareName ? `${command} was not found on PATH` : `${command} is not an executable file`);
}

function possibleFileNames(command: string): string[] {
	if (process.platform !== 'win32') {
		return [command];
	}

	// Windows won't run a file with no extension, but what follows the last dot might only be part of a version number.
	return path.extname(command) ? [command, `${command}.exe`] : [`${command}.exe`];
}

function isExecutableFile(file: string): boolean {
	try {
		// On Windows, X_OK only checks that the file exists.
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}
