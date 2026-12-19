"""Descriptor-based report storage for the B1 read-only preflight.

The preflight refuses to follow symlinks or paths that resolve outside the
worktree, and creates directories/files with restrictive permissions. Opening
each child relative to its parent descriptor with O_NOFOLLOW avoids the
check-then-use gap of path-based mkdir/open calls where the platform supports
it.
"""

import errno
import os
import pathlib
import stat

CACHE_DIRECTORY = ".cache"
REPORT_DIRECTORY = "b1-cloudflare-preflight"
REPORT_RELATIVE_DIRECTORY = pathlib.Path(CACHE_DIRECTORY) / REPORT_DIRECTORY

_OPEN_DIRECTORY_FLAGS = os.O_RDONLY
for _flag_name in ("O_DIRECTORY", "O_NOFOLLOW", "O_CLOEXEC"):
    _flag = getattr(os, _flag_name, 0)
    if _flag:
        _OPEN_DIRECTORY_FLAGS |= _flag

_OPEN_EXCLUSIVE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL
for _flag_name in ("O_NOFOLLOW", "O_CLOEXEC"):
    _flag = getattr(os, _flag_name, 0)
    if _flag:
        _OPEN_EXCLUSIVE_FLAGS |= _flag


def _require_platform_support():
    """Fail closed when the required secure directory primitives are absent."""
    missing_flags = [
        name for name in ("O_NOFOLLOW", "O_DIRECTORY")
        if not getattr(os, name, 0)
    ]
    if missing_flags:
        raise RuntimeError(
            "Secure report storage requires " + ", ".join(missing_flags) + "."
        )
    supports_dir_fd = getattr(os, "supports_dir_fd", ())
    if os.open not in supports_dir_fd or os.mkdir not in supports_dir_fd:
        raise RuntimeError(
            "Secure report storage requires directory-relative open and mkdir support."
        )
    if not hasattr(os, "fchmod"):
        raise RuntimeError("Secure report storage requires fchmod to enforce mode 0700.")


def _validate_worktree_root(root):
    root_path = pathlib.Path(root)
    try:
        root_stat = os.lstat(root_path)
    except FileNotFoundError as error:
        raise RuntimeError("Refusing to use repository root: it does not exist.") from error
    if stat.S_ISLNK(root_stat.st_mode):
        raise RuntimeError("Refusing to use repository root: symbolic links are not permitted.")
    if not stat.S_ISDIR(root_stat.st_mode):
        raise RuntimeError("Refusing to use repository root: a directory is required.")
    return pathlib.Path(os.path.realpath(root_path))


def _verify_real_path_in_worktree(path, root_path, label):
    resolved = pathlib.Path(os.path.realpath(path))
    try:
        resolved.relative_to(root_path)
    except ValueError as error:
        raise RuntimeError(f"Refusing to use {label}: path resolves outside the worktree.") from error
    if resolved != path:
        raise RuntimeError(f"Refusing to use {label}: symbolic links are not permitted.")


def _validate_existing_directory(path, root_path, label):
    try:
        entry_stat = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISLNK(entry_stat.st_mode):
        raise RuntimeError(f"Refusing to use {label}: symbolic links are not permitted.")
    if not stat.S_ISDIR(entry_stat.st_mode):
        raise RuntimeError(f"Refusing to use {label}: a real directory is required.")
    _verify_real_path_in_worktree(path, root_path, label)


def _open_root_directory(root_path):
    try:
        root_fd = os.open(root_path, _OPEN_DIRECTORY_FLAGS)
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR):
            raise RuntimeError("Refusing to use repository root: a real directory is required.") from error
        raise
    try:
        if not stat.S_ISDIR(os.fstat(root_fd).st_mode):
            raise RuntimeError("Refusing to use repository root: a directory is required.")
    except BaseException:
        os.close(root_fd)
        raise
    return root_fd


def _open_directory_at(parent_fd, name, label):
    try:
        return os.open(name, _OPEN_DIRECTORY_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        raise
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR):
            raise RuntimeError(
                f"Refusing to use {label}: symbolic links and non-directories are not permitted."
            ) from error
        raise


def _open_or_create_directory_at(parent_fd, name, label):
    try:
        return _open_directory_at(parent_fd, name, label)
    except FileNotFoundError:
        pass
    try:
        os.mkdir(name, 0o700, dir_fd=parent_fd)
    except FileExistsError:
        pass
    return _open_directory_at(parent_fd, name, label)


def _enforce_private_directory_mode(directory_fd, label):
    try:
        os.fchmod(directory_fd, 0o700)
        mode = stat.S_IMODE(os.fstat(directory_fd).st_mode)
    except OSError as error:
        raise RuntimeError(f"Refusing to use {label}: could not enforce mode 0700.") from error
    if mode & 0o077:
        raise RuntimeError(f"Refusing to use {label}: mode 0700 could not be enforced.")


def prepare_report_directory(root):
    """Validate the worktree and .cache, then return (report_dir_fd, relative_dir)."""
    _require_platform_support()
    root_path = _validate_worktree_root(root)
    cache_path = root_path / CACHE_DIRECTORY
    report_path = cache_path / REPORT_DIRECTORY

    _validate_existing_directory(cache_path, root_path, ".cache")

    root_fd = _open_root_directory(root_path)
    cache_fd = None
    report_fd = None
    try:
        cache_fd = _open_or_create_directory_at(root_fd, CACHE_DIRECTORY, ".cache")
        _enforce_private_directory_mode(cache_fd, ".cache")
        _verify_real_path_in_worktree(cache_path, root_path, ".cache")

        _validate_existing_directory(report_path, root_path, "report directory")
        report_fd = _open_or_create_directory_at(cache_fd, REPORT_DIRECTORY, "report directory")
        _enforce_private_directory_mode(report_fd, "report directory")
        _verify_real_path_in_worktree(report_path, root_path, "report directory")
        return report_fd, REPORT_RELATIVE_DIRECTORY
    except BaseException:
        if report_fd is not None:
            os.close(report_fd)
        raise
    finally:
        try:
            if cache_fd is not None:
                os.close(cache_fd)
        finally:
            os.close(root_fd)


def open_unique_report(report_dir_fd, base_name):
    """Exclusively create a 0600 report file inside the validated directory fd."""
    _require_platform_support()
    if (
        not isinstance(base_name, str)
        or not base_name
        or "/" in base_name
        or "\\" in base_name
        or base_name in (".", "..")
    ):
        raise ValueError("Report base name must be a single safe path component.")
    for suffix in range(1000):
        name = base_name + (f"-{suffix}" if suffix else "") + ".json"
        try:
            fd = os.open(name, _OPEN_EXCLUSIVE_FLAGS, 0o600, dir_fd=report_dir_fd)
            return fd, name
        except FileExistsError:
            continue
    raise RuntimeError("Could not allocate a unique sanitized report filename.")
