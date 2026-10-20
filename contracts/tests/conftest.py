import sys
from pathlib import Path

# Make the reference helper (gate_v1.py) importable from the contract tests.
sys.path.insert(0, str(Path(__file__).resolve().parent))
