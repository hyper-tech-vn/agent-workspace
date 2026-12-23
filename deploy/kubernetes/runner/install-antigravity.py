"""Install the pinned official Linux x64 Antigravity CLI into the runner image."""
import hashlib
import shutil
import tarfile
import tempfile
from pathlib import Path
from urllib.request import urlopen

SOURCE = ('https://storage.googleapis.com/antigravity-public/antigravity-cli/'
          '1.6.3-6436761342181376/linux-x64/cli_linux_x64.tar.gz')
DIGEST = ('f54007ef7aaafea36535459780c4450f86bf37c402503a87d880363645400eab63'
          'fda19fcf2deb55e451bbf901968ece1590e648a91e43be3ac072314ce1104f')
LIMIT = 512 * 1024 * 1024

with tempfile.TemporaryDirectory(prefix='antigravity-') as folder:
    archive = Path(folder, 'cli.tar.gz')
    digest = hashlib.sha512()
    with urlopen(SOURCE, timeout=60) as response, archive.open('xb') as destination:
        for chunk in iter(lambda: response.read(1024 * 1024), b''):
            if destination.tell() + len(chunk) > LIMIT:
                raise ValueError('Vendor payload exceeds the image build limit')
            digest.update(chunk)
            destination.write(chunk)
    if digest.hexdigest() != DIGEST:
        raise ValueError('Pinned vendor checksum differs')
    with tarfile.open(archive, 'r:gz') as package:
        binary = package.getmember('antigravity')
        if not binary.isfile() or not 0 < binary.size <= LIMIT:
            raise ValueError('Unexpected vendor executable')
        target = Path('/usr/local/bin/agy')
        with package.extractfile(binary) as source, target.open('xb') as destination:
            shutil.copyfileobj(source, destination)
        target.chmod(0o755)
