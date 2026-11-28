#!/usr/bin/env python3
"""Append a zlib-compressed bundle + RSTRSFX1 trailer onto rstream-portable-sfx.exe."""

from __future__ import annotations

import hashlib
import os
import struct
import sys
import zlib
from pathlib import Path

MAGIC = b"RSTRSFX1"
TRAILER_STRUCT = struct.Struct("<Q32s8s")

WINDOWS_SYSTEM_DLLS = {
    "advapi32.dll", "avicap32.dll", "avrt.dll", "bcrypt.dll", "bcryptprimitives.dll",
    "comctl32.dll", "comdlg32.dll", "crypt32.dll", "d2d1.dll", "d3d11.dll",
    "d3dcompiler_47.dll", "dnsapi.dll", "dwmapi.dll", "dwrite.dll", "dxgi.dll",
    "gdi32.dll", "imm32.dll", "iphlpapi.dll", "kernel32.dll", "mmdevapi.dll",
    "msvcrt.dll", "ncrypt.dll", "netapi32.dll", "normaliz.dll", "ntdll.dll",
    "ole32.dll", "oleaut32.dll", "opengl32.dll", "powrprof.dll", "propsys.dll",
    "psapi.dll", "rpcrt4.dll", "secur32.dll", "setupapi.dll", "shcore.dll",
    "shell32.dll", "shlwapi.dll", "ucrtbase.dll", "user32.dll", "userenv.dll",
    "uxtheme.dll", "version.dll", "winhttp.dll", "winmm.dll", "winspool.drv",
    "wldap32.dll", "ws2_32.dll", "wtsapi32.dll",
}


def is_windows_system_dll(name: str) -> bool:
    low = name.lower()
    return (
        low in WINDOWS_SYSTEM_DLLS
        or low.startswith("api-ms-win-")
        or low.startswith("ext-ms-win-")
    )


def read_pe_imports(pe_path: Path) -> list[str]:
    data = pe_path.read_bytes()
    if len(data) < 0x40 or data[:2] != b"MZ":
        return []
    pe_off = struct.unpack_from("<I", data, 0x3C)[0]
    if data[pe_off : pe_off + 4] != b"PE\x00\x00":
        return []
    num_sections, _, _, _, opt_size, _ = struct.unpack_from("<HIIIHH", data, pe_off + 6)
    opt_off = pe_off + 24
    magic = struct.unpack_from("<H", data, opt_off)[0]
    dd_off = opt_off + (112 if magic == 0x20B else 96)
    num_rvas = struct.unpack_from("<I", data, dd_off - 4)[0]
    if num_rvas < 2:
        return []
    imp_rva, _ = struct.unpack_from("<II", data, dd_off + 8)
    if imp_rva == 0:
        return []
    sec_off = opt_off + opt_size
    sections = []
    for i in range(num_sections):
        vsize, va, raw_size, raw_ptr = struct.unpack_from("<IIII", data, sec_off + i * 40 + 8)
        sections.append((va, max(vsize, raw_size), raw_ptr))

    def rva_to_off(rva: int) -> int | None:
        for va, span, raw_ptr in sections:
            if va <= rva < va + span:
                return raw_ptr + (rva - va)
        return None

    desc_off = rva_to_off(imp_rva)
    if desc_off is None:
        return []
    imports: list[str] = []
    while desc_off + 20 <= len(data):
        ilt, ts, fwd, name_rva, iat = struct.unpack_from("<IIIII", data, desc_off)
        if ilt == 0 and ts == 0 and fwd == 0 and name_rva == 0 and iat == 0:
            break
        noff = rva_to_off(name_rva)
        if noff is not None:
            end = data.find(b"\x00", noff)
            if end != -1:
                imports.append(data[noff:end].decode("ascii", errors="replace"))
        desc_off += 20
    return imports


def verify_pe_closure(stub_path: Path, files: list[Path]) -> None:
    stub_missing = [d for d in read_pe_imports(stub_path) if not is_windows_system_dll(d)]
    if stub_missing:
        raise RuntimeError(f"SFX stub {stub_path.name} imports non-OS DLLs: {stub_missing}")
    bundled = {p.name.lower() for p in files}
    for fpath in files:
        if fpath.suffix.lower() not in (".exe", ".dll"):
            continue
        missing = [
            d
            for d in read_pe_imports(fpath)
            if d.lower() not in bundled and not is_windows_system_dll(d)
        ]
        if missing:
            raise RuntimeError(f"{fpath.name} imports unbundled non-OS DLLs: {missing}")


def pack(stub_path: Path, out_path: Path, files: list[Path]) -> None:
    if not stub_path.is_file():
        raise FileNotFoundError(f"Stub executable not found: {stub_path}")
    if not files:
        raise ValueError("At least one payload file is required")

    repo_root = Path(__file__).resolve().parent.parent
    existing_names = {p.name for p in files}
    files = list(files)
    for extra_name in ("LICENSE", "THIRD_PARTY_LICENSES.md"):
        extra_path = repo_root / extra_name
        if extra_path.is_file() and extra_name not in existing_names:
            files.append(extra_path)
            existing_names.add(extra_name)

    verify_pe_closure(stub_path, files)

    compressor = zlib.compressobj(level=6)
    hasher = hashlib.sha256()
    payload_len = 0

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")

    with stub_path.open("rb") as stub_f, tmp_path.open("wb") as out_f:
        while chunk := stub_f.read(1024 * 1024):
            out_f.write(chunk)

        def write_compressed(raw: bytes) -> None:
            nonlocal payload_len
            comp = compressor.compress(raw)
            if comp:
                out_f.write(comp)
                hasher.update(comp)
                payload_len += len(comp)

        write_compressed(struct.pack("<I", len(files)))
        for fpath in files:
            if not fpath.is_file():
                raise FileNotFoundError(f"Payload file missing: {fpath}")
            name_bytes = fpath.name.encode("utf-8")
            size = fpath.stat().st_size
            write_compressed(struct.pack("<I", len(name_bytes)) + name_bytes + struct.pack("<Q", size))
            with fpath.open("rb") as pf:
                while block := pf.read(1024 * 1024):
                    write_compressed(block)

        tail = compressor.flush()
        if tail:
            out_f.write(tail)
            hasher.update(tail)
            payload_len += len(tail)

        digest = hasher.digest()
        out_f.write(TRAILER_STRUCT.pack(payload_len, digest, MAGIC))

    os.chmod(tmp_path, 0o755)
    tmp_path.replace(out_path)

    # Self-check written trailer & digest.
    total = out_path.stat().st_size
    with out_path.open("rb") as vf:
        vf.seek(total - TRAILER_STRUCT.size)
        rec_len, rec_sha, rec_magic = TRAILER_STRUCT.unpack(vf.read(TRAILER_STRUCT.size))
        assert rec_magic == MAGIC, "trailer magic check failed"
        assert rec_len == payload_len, "trailer length check failed"
        vf.seek(total - TRAILER_STRUCT.size - rec_len)
        check_hasher = hashlib.sha256()
        rem = rec_len
        while rem > 0:
            buf = vf.read(min(1024 * 1024, rem))
            assert buf, "unexpected EOF verifying portable exe"
            check_hasher.update(buf)
            rem -= len(buf)
        assert check_hasher.digest() == rec_sha, "trailer SHA-256 verification failed"

    print(
        f"Packed {len(files)} files into {out_path} "
        f"({total / (1024 * 1024):.2f} MiB, sha256={digest.hex()[:16]})"
    )


def main(argv: list[str]) -> int:
    if len(argv) < 4:
        print(
            f"Usage: {argv[0]} <stub.exe> <out.exe> <rstream.exe> [dlls...]",
            file=sys.stderr,
        )
        return 1
    pack(Path(argv[1]), Path(argv[2]), [Path(p) for p in argv[3:]])
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
