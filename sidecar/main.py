"""
DataTalk Python Sidecar — loopback-only FastAPI on port 8090.
Runs sandboxed Python execution (pandas / matplotlib / scipy / sklearn) that
has no viable JS replacement. The Node Express backend (:8080) is the only
caller — the frontend never talks to this service directly.
"""
import io
import sys

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Any, Dict, List, Optional

# Ensure UTF-8 output on Windows
if sys.stdout and hasattr(sys.stdout, "buffer"):
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
if sys.stderr and hasattr(sys.stderr, "buffer"):
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")

import pandas as pd

from code_sandbox import execute_code

app = FastAPI(title="DataTalk Sidecar", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:8080", "http://127.0.0.1:8080"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    return {"status": "ok", "service": "sidecar"}


class ExecuteCodeRequest(BaseModel):
    code: str
    session_id: Optional[str] = None
    rows: Optional[List[Dict[str, Any]]] = None  # JSON rows -> dataframe
    timeout_s: Optional[int] = 30


class Artifact(BaseModel):
    type: str  # "image"
    b64: str


class ExecuteCodeResponse(BaseModel):
    stdout: str
    stderr: str
    result_json: Optional[Any] = None
    artifacts: List[Artifact] = []
    error: Optional[str] = None
    success: bool


@app.post("/execute-code", response_model=ExecuteCodeResponse)
def execute_code_endpoint(req: ExecuteCodeRequest):
    df = pd.DataFrame(req.rows) if req.rows else pd.DataFrame()
    result = execute_code(req.code, dataframe=df if not df.empty else None)
    artifacts = [Artifact(type="image", b64=fig) for fig in result.figures]
    return ExecuteCodeResponse(
        stdout=result.stdout,
        stderr=result.stderr,
        artifacts=artifacts,
        error=result.error,
        success=result.success,
    )



class RenderChartRequest(BaseModel):
    chart: Dict[str, Any]


@app.post("/render-chart")
def render_chart_endpoint(req: RenderChartRequest):
    """Render a Recharts-style JSON chart spec to a base64 PNG (for PDF export).
    Ported from DataTalk backend/app/utils/pdf_generator.py::_render_json_chart."""
    import base64
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    c = req.chart or {}
    data, x_key, y_key = c.get("data") or [], c.get("x_key"), c.get("y_key")
    if not data or not x_key or not y_key:
        return {"b64": None}
    y_keys = y_key if isinstance(y_key, list) else [y_key]
    chart_type = c.get("type", "bar")

    def nums(k):
        return [float(row.get(k, 0) or 0) for row in data]

    try:
        x_vals = [str(row.get(x_key, ""))[:20] for row in data]
        fig, ax = plt.subplots(figsize=(7, 4))
        if chart_type == "line":
            for yk in y_keys:
                ax.plot(x_vals, nums(yk), marker="o", label=yk)
            if len(y_keys) > 1:
                ax.legend()
            plt.xticks(rotation=45, ha="right")
        elif chart_type == "pie":
            ax.pie(nums(y_keys[0]), labels=x_vals, autopct="%1.1f%%")
        elif chart_type == "scatter":
            try:
                ax.scatter([float(x) for x in x_vals], nums(y_keys[0]), color="#3b82f6")
            except ValueError:
                ax.scatter(x_vals, nums(y_keys[0]), color="#3b82f6")
        else:  # bar and anything unknown
            ax.bar(x_vals, nums(y_keys[0]), color="#3b82f6")
            ax.set_ylabel(y_keys[0])
            plt.xticks(rotation=45, ha="right")
        ax.set_title(c.get("title", "Chart"))
        plt.tight_layout()
        buf = io.BytesIO()
        fig.savefig(buf, format="png", dpi=150)
        plt.close(fig)
        return {"b64": base64.b64encode(buf.getvalue()).decode()}
    except Exception as e:  # a bad chart must not break the whole PDF
        plt.close("all")
        return {"b64": None, "error": str(e)}

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        "main:app",
        host="127.0.0.1",
        port=8090,
        workers=1,
        log_level="info",
    )
