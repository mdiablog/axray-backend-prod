import urllib.request
import json
import ssl

# Deshabilitar verificación SSL estricta si es necesario (generalmente no lo es, pero previene problemas locales)
context = ssl._create_unverified_context()

import os
api_key = os.getenv("RENDER_API_KEY", "your_render_api_key_here")
owner_id = os.getenv("RENDER_OWNER_ID", "your_render_owner_id_here")

env_vars = [
    {"key": "MONGODB_URI", "value": os.getenv("MONGODB_URI", "mongodb+srv://user:pass@cluster.mongodb.net/axray")},
    {"key": "FIREBASE_PROJECT_ID", "value": os.getenv("FIREBASE_PROJECT_ID", "axray-project-id")},
    {"key": "FIREBASE_CLIENT_EMAIL", "value": os.getenv("FIREBASE_CLIENT_EMAIL", "service-account@project.iam.gserviceaccount.com")},
    {"key": "FIREBASE_PRIVATE_KEY", "value": os.getenv("FIREBASE_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n")},
    {"key": "PORT", "value": "3001"},
    {"key": "NODE_ENV", "value": "production"},
    {"key": "ALLOWED_ORIGINS", "value": "https://apexconsilium.com"}
]
]

payload = {
    "type": "web_service",
    "name": "axray-backend",
    "ownerId": owner_id,
    "repo": "https://github.com/mdiablog/axray-backend",
    "branch": "main",
    "autoDeploy": "yes",
    "serviceDetails": {
        "env": "node",
        "envSpecificDetails": {
            "buildCommand": "npm install",
            "startCommand": "node app.js"
        },
        "plan": "free"
    },
    "envVars": env_vars
}

req = urllib.request.Request(
    "https://api.render.com/v1/services",
    data=json.dumps(payload).encode("utf-8"),
    headers={
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Python"
    }
)

try:
    with urllib.request.urlopen(req, context=context) as response:
        res_data = json.loads(response.read().decode("utf-8"))
        print("SERVICIO WEB CREADO EXITOSAMENTE EN RENDER!")
        print("Raw Response:", json.dumps(res_data, indent=2))
except urllib.error.HTTPError as e:
    print(f"HTTP ERROR: Code {e.code}")
    print(e.read().decode("utf-8"))
except Exception as e:
    print(f"ERROR: {str(e)}")
