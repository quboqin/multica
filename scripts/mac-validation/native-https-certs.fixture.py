"""Explicit offline test setup only; never reads production certificates."""
from pathlib import Path
import shutil
import subprocess
import sys

root = Path(sys.argv[1]).resolve()
root.mkdir(mode=0o700)  # Refuse to overwrite any existing identity directory.
program = shutil.which("openssl")
if not program:
    raise RuntimeError("TEST_OPENSSL_REQUIRED")


def openssl(*args):
    subprocess.run([program, *args], cwd=root, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


(root / "ca.cnf").write_text("[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\n[dn]\n[v3_ca]\n"
                             "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n"
                             "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n")
openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem",
        "-subj", "/CN=Multica ephemeral test CA", "-days", "2", "-config", "ca.cnf", "-extensions", "v3_ca")
for name in ["server", "controller", "reporter"]:
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", name + ".key",
            "-out", name + ".csr", "-subj", "/CN=" + name)
    purpose = "serverAuth\nsubjectAltName=IP:127.0.0.1" if name == "server" else "clientAuth"
    (root / (name + ".ext")).write_text("basicConstraints=critical,CA:FALSE\n"
                                      "keyUsage=critical,digitalSignature,keyEncipherment\n"
                                      "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n"
                                      "extendedKeyUsage=" + purpose + "\n")
    openssl("x509", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
            "-out", name + ".pem", "-days", "2", "-extfile", name + ".ext")
print("TEST_TLS_IDENTITIES_CREATED")
