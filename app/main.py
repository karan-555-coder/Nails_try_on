import warnings

warnings.filterwarnings(
    "ignore",
    message="SymbolDatabase.GetPrototype\\(\\) is deprecated.*",
    category=UserWarning,
    module="google.protobuf.symbol_database",
)

import asyncio
import json
import mimetypes
import os
import time

# Windows' registry often maps these wrongly; browsers refuse JS modules / streaming
# WASM served with the wrong Content-Type.
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/octet-stream", ".task")
mimetypes.add_type("image/webp", ".webp")

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, UploadFile, File, Query
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from app.config import (
    MAX_CAPTURE_DIM,
    MAX_SEND_FPS,
    NAIL_ALPHA,
    NAIL_BLUR,
    NO_HAND_COOLDOWN,
    MAX_PROCESS_FPS,
)
from app.utils.color import hex_to_rgb
from app.services.frame_processor import process_frame_with_hand_status
from app.services.pattern_static_painter import paint_with_pattern
from app.services.nail_detector import detect_nails, NailApiUnavailable


def create_app() -> FastAPI:
    app = FastAPI()
    app.mount("/static", StaticFiles(directory="static"), name="static")
    app.mount("/patterns", StaticFiles(directory="sample-images"), name="patterns")

    @app.get("/")
    async def get_tryon():
        """Real-time try-on: hand tracking and nail rendering run in the browser."""
        with open("static/tryon.html", "r", encoding="utf-8") as f:
            return HTMLResponse(f.read())

    @app.get("/classic")
    async def get_index():
        """Original server-side pipeline (WebSocket frames + RoBoFlow segmentation)."""
        with open("static/index.html", "r", encoding="utf-8") as f:
            html = f.read()
        html = html.replace("{{MAX_CAPTURE_DIM}}", str(MAX_CAPTURE_DIM))
        html = html.replace("{{MAX_SEND_FPS}}", str(MAX_SEND_FPS))
        html = html.replace("{{NAIL_ALPHA}}", str(NAIL_ALPHA))
        html = html.replace("{{IMAGE_QUALITY}}", "80")
        return HTMLResponse(html)

    @app.websocket("/ws/{session_id}")
    async def websocket_endpoint(websocket: WebSocket, session_id: str, color: str = "FF0000", opacity: str = str(NAIL_ALPHA)):
        await websocket.accept()
        last_process_time = 0.0
        min_interval = 1.0 / MAX_PROCESS_FPS
        skip_until = 0
        current_color = hex_to_rgb(color)
        current_opacity = float(opacity)

        try:
            while True:
                message = await websocket.receive()

                if message["type"] == "websocket.disconnect":
                    break

                if message["type"] == "websocket.receive":
                    if "text" in message:
                        try:
                            payload = json.loads(message["text"])
                            if isinstance(payload, dict):
                                if payload.get("type") == "color":
                                    new_color = payload.get("value", "FF0000")
                                    current_color = hex_to_rgb(new_color)
                                elif payload.get("type") == "opacity":
                                    new_opacity = payload.get("value", NAIL_ALPHA)
                                    current_opacity = max(0.1, min(0.8, float(new_opacity)))
                        except Exception:
                            pass
                        continue

                    data = message.get("bytes")
                    if data is None:
                        continue

                    now = time.time()
                    if now < skip_until:
                        await websocket.send_bytes(data)
                        continue
                    if now - last_process_time < min_interval:
                        await websocket.send_bytes(data)
                        continue

                    processed, hands_found, _ = await asyncio.to_thread(
                        process_frame_with_hand_status, data, current_color, current_opacity
                    )
                    last_process_time = now

                    if not hands_found:
                        skip_until = now + NO_HAND_COOLDOWN

                    await websocket.send_bytes(processed)
        except WebSocketDisconnect:
            pass
        except Exception:
            try:
                await websocket.close()
            except Exception:
                pass

    @app.post("/paint")
    async def paint_endpoint(
        file: UploadFile = File(...),
        color: str = Query("FF0000"),
        opacity: str = Query(str(NAIL_ALPHA)),
    ):
        """Process an uploaded image and return the painted result."""
        image_bytes = await file.read()
        processed, _, _ = await asyncio.to_thread(
            process_frame_with_hand_status,
            image_bytes,
            hex_to_rgb(color),
            float(opacity),
            NAIL_BLUR
        )
        return Response(content=processed, media_type="image/jpeg")

    @app.post("/api/nails")
    async def nails_endpoint(file: UploadFile = File(...)):
        """Nail outlines (RoBoFlow segmentation) for an uploaded photo.

        The try-on page sends its already-oriented, downscaled JPEG and uses the
        polygons to fit each extension exactly onto the real nail. Coordinates are
        pixels of the uploaded image.
        """
        image_bytes = await file.read()
        if len(image_bytes) > 8 * 1024 * 1024:
            return JSONResponse({"error": "image too large", "predictions": []}, status_code=413)
        try:
            result = await asyncio.to_thread(detect_nails, image_bytes)
        except NailApiUnavailable as exc:  # answered at once, no network wait
            return JSONResponse({"error": str(exc), "predictions": []}, status_code=503)
        except Exception as exc:  # network / API key problems: the page falls back to landmarks only
            return JSONResponse({"error": str(exc), "predictions": []}, status_code=502)
        predictions = [
            {
                "confidence": p.get("confidence"),
                "points": [[float(pt["x"]), float(pt["y"])] for pt in p.get("points", [])],
            }
            for p in result.get("predictions", [])
            if p.get("points")
        ]
        image = result.get("image") or {}
        return {"width": image.get("width"), "height": image.get("height"), "predictions": predictions}

    @app.get("/api/patterns")
    async def list_patterns():
        """Return a list of available pattern image filenames matching sample-*.png."""
        directory = "sample-images"
        files = sorted(
            f
            for f in os.listdir(directory)
            if f.startswith("sample-") and f.lower().endswith((".png", ".webp"))
        )
        return {"patterns": files}

    @app.post("/paint_pattern")
    async def paint_pattern_endpoint(
        file: UploadFile = File(...),
        pattern: str = Query(...),
    ):
        """Overlay the selected nail pattern onto the uploaded hand image."""
        image_bytes = await file.read()
        safe_name = os.path.basename(pattern)
        pattern_path = os.path.join("sample-images", safe_name)

        if not os.path.isfile(pattern_path):
            return Response(content=image_bytes, media_type="image/jpeg", status_code=400)

        processed = await asyncio.to_thread(
            paint_with_pattern,
            image_bytes,
            pattern_path,
        )
        return Response(content=processed, media_type="image/jpeg")

    return app


app = create_app()


def main():
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)


if __name__ == "__main__":
    main()
