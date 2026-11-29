"""Public measured-data benchmark, distinct from MotoGuard's 12 V bench model."""
import os
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
__version__ = "0.2.0"
