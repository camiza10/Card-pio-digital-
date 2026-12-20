import cv2
import numpy as np
from PIL import Image
import os
import subprocess
import math

SRC_DIR = "/working_dir/c_f3ef3d6fc0ead969/user_uploaded_files/ttl=63d/tool_generated"
INTER_DIR = "/working_dir/c_f3ef3d6fc0ead969/artifacts/file_generation/ttl=63d/intermediate"
OUT_DIR = "/working_dir/c_f3ef3d6fc0ead969/artifacts/file_generation/ttl=63d/output"
os.makedirs(INTER_DIR, exist_ok=True)
os.makedirs(OUT_DIR, exist_ok=True)

# 1. Load the 6 reference-locked stages + Original Hero photo
FILES = {
    "stage1_dough": os.path.join(SRC_DIR, "watermarked_img_7257633692494796688.jpg"),
    "stage2_sauce": os.path.join(SRC_DIR, "watermarked_img_16045271467792024081.jpg"),
    "stage3_raw_toppings": os.path.join(SRC_DIR, "watermarked_img_568758787731666829.jpg"),
    "stage4_baked": os.path.join(SRC_DIR, "watermarked_img_6178370840530342012.jpg"),
    "stage5_basil": os.path.join(SRC_DIR, "watermarked_img_13001377740808819520.jpg"),
    "stage6_original_hero": os.path.join(SRC_DIR, "watermarked_img_13801886029886412584.jpg"),
    "stage7_steam_hero": os.path.join(SRC_DIR, "watermarked_img_18331636841654572918.jpg"),
}

W, H = 1280, 720
FPS = 24
DURATION_SEC = 10.0
TOTAL_FRAMES = int(FPS * DURATION_SEC)  # 240 frames

def load_rgb(path):
    im = Image.open(path).convert("RGB").resize((W, H), Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0

imgs = {k: load_rgb(v) for k, v in FILES.items()}

# Save high-quality optimized Poster from the exact original Hero photograph
poster_path = os.path.join(OUT_DIR, "hero_pizza_poster.jpg")
Image.open(FILES["stage6_original_hero"]).convert("RGB").resize((W, H), Image.Resampling.LANCZOS).save(
    poster_path, format="JPEG", quality=88, optimize=True
)
print("Saved poster:", poster_path, os.path.getsize(poster_path))

# Precompute coordinate grids normalized to [0, 1]
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
xn = xx / float(W)
yn = yy / float(H)

# Pizza center and perspective ellipse on the stone slab
PCX, PCY = 0.515, 0.565
PRX, PRY = 0.365, 0.235
dx_p = (xn - PCX) / PRX
dy_p = (yn - PCY) / PRY
r_pizza = np.sqrt(dx_p**2 + dy_p**2)
theta_pizza = np.arctan2(dy_p, dx_p)  # [-pi, pi]

# Soft mask for the pizza interior (where sauce, toppings, and steam live)
pizza_interior_mask = np.clip(1.0 - np.clip((r_pizza - 0.78) / 0.25, 0.0, 1.0), 0.0, 1.0)
pizza_full_mask = np.clip(1.0 - np.clip((r_pizza - 1.02) / 0.18, 0.0, 1.0), 0.0, 1.0)

# Oven fire region mask (top-right background glow)
oven_mask = np.exp(-(((xn - 0.68) / 0.26) ** 2 + ((yn - 0.16) / 0.22) ** 2))

# Precompute multi-octave seamless procedural turbulence field for realistic volumetric steam
np.random.seed(42)
def generate_tileable_noise(h, w, scale):
    gh, gw = max(4, int(h // scale)), max(4, int(w // scale))
    grid = np.random.randn(gh, gw).astype(np.float32)
    # Make vertically & horizontally periodic
    grid[-1, :] = grid[0, :]
    grid[:, -1] = grid[:, 0]
    up = cv2.resize(grid, (w, h), interpolation=cv2.INTER_CUBIC)
    return up

n1 = generate_tileable_noise(H, W, 64)
n2 = generate_tileable_noise(H, W, 32)
n3 = generate_tileable_noise(H, W, 16)
base_turb = 0.55 * n1 + 0.30 * n2 + 0.15 * n3
base_turb = (base_turb - base_turb.min()) / (base_turb.max() - base_turb.min() + 1e-6)

def sample_steam_field(t_norm, intensity=1.0):
    if intensity <= 0.001:
        return np.zeros((H, W, 1), dtype=np.float32)
    # Upward buoyancy advection + gentle horizontal curl drift
    shift_y1 = int((t_norm * H * 1.6) % H)
    shift_x1 = int((math.sin(t_norm * 2 * math.pi) * 45) % W)
    shift_y2 = int((t_norm * H * 2.4) % H)
    shift_x2 = int((math.cos(t_norm * 2 * math.pi) * 35) % W)

    layer1 = np.roll(np.roll(base_turb, -shift_y1, axis=0), shift_x1, axis=1)
    layer2 = np.roll(np.roll(base_turb, -shift_y2, axis=0), -shift_x2, axis=1)
    combined = np.clip((layer1 * 0.6 + layer2 * 0.4) ** 1.75, 0.0, 1.0)

    # Spatial envelope: steam rises from the hot pizza center & burrata (yn ~ 0.62 up to yn ~ 0.08)
    horiz_env = np.exp(-((xn - 0.51) / 0.24) ** 2) + 0.55 * np.exp(-((xn - 0.48) / 0.34) ** 2)
    vert_env = np.clip((0.68 - yn) / 0.56, 0.0, 1.0) * np.clip((yn - 0.02) / 0.22, 0.0, 1.0)
    plume = combined * horiz_env * vert_env * intensity
    plume = cv2.GaussianBlur(plume, (25, 25), 0)
    return plume[..., None]

def smoothstep(edge0, edge1, x):
    t = np.clip((x - edge0) / (edge1 - edge0 + 1e-6), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)

def shift_vertical_with_blur(img, dy_pixels):
    if abs(dy_pixels) < 0.25:
        return img
    M = np.float32([[1, 0, 0], [0, 1, dy_pixels]])
    shifted = cv2.warpAffine(img, M, (W, H), borderMode=cv2.BORDER_REFLECT)
    ksize = max(1, int(abs(dy_pixels) * 0.5) | 1)
    if ksize >= 3:
        shifted = cv2.GaussianBlur(shifted, (1, ksize), 0)
    return shifted

# Precompute Dense Optical Flow between Stage 3 (raw toppings) and Stage 4 (baked pizza)
gray3 = cv2.cvtColor((imgs["stage3_raw_toppings"] * 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
gray4 = cv2.cvtColor((imgs["stage4_baked"] * 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
flow_3_to_4 = cv2.calcOpticalFlowFarneback(gray3, gray4, None, 0.5, 3, 25, 3, 7, 1.5, 0)
# Smooth flow and restrict to pizza region so stone background stays rock-solid
flow_3_to_4[..., 0] = cv2.GaussianBlur(flow_3_to_4[..., 0], (31, 31), 0) * pizza_full_mask
flow_3_to_4[..., 1] = cv2.GaussianBlur(flow_3_to_4[..., 1], (31, 31), 0) * pizza_full_mask

def morph_with_flow(imgA, imgB, flowAB, alpha):
    alpha = float(np.clip(alpha, 0.0, 1.0))
    map_x_A = (xx - alpha * flowAB[..., 0]).astype(np.float32)
    map_y_A = (yy - alpha * flowAB[..., 1]).astype(np.float32)
    map_x_B = (xx + (1.0 - alpha) * flowAB[..., 0]).astype(np.float32)
    map_y_B = (yy + (1.0 - alpha) * flowAB[..., 1]).astype(np.float32)
    warpA = cv2.remap(imgA, map_x_A, map_y_A, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    warpB = cv2.remap(imgB, map_x_B, map_y_B, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    return (1.0 - alpha) * warpA + alpha * warpB

frames_dir = os.path.join(INTER_DIR, "hero_frames")
os.makedirs(frames_dir, exist_ok=True)

print("Synthesizing", TOTAL_FRAMES, "cinematic frames...")

for f_idx in range(TOTAL_FRAMES):
    t = f_idx / float(FPS)  # 0.0 to 10.0s
    t_norm = f_idx / float(TOTAL_FRAMES)

    # -------------------------------------------------------------------------
    # SCENE TIMELINE (10.0s Seamless Commercial Loop):
    # 0.0s - 1.3s: Cena 1 — Massa artesanal aberta na pedra (Stage 1)
    # 1.3s - 2.8s: Cena 2A — Molho de tomate San Marzano espalhado em espiral (Stage 1 -> Stage 2)
    # 2.8s - 4.3s: Cena 2B — Mussarela e Pepperoni distribuídos sobre o molho (Stage 2 -> Stage 3)
    # 4.3s - 5.9s: Cena 3 — Assamento no Forno a Lenha: borda dourada e queijo borbulhando (Stage 3 -> Stage 4)
    # 5.9s - 7.1s: Cena 4A — Folhas de manjericão fresco e Burrata cremosa ao centro (Stage 4 -> Stage 5 -> Stage 6 Original)
    # 7.1s - 9.1s: Cena 4B — Pizza pronta idêntica à foto original soltando vapor quente (Stage 6 + Stage 7 + Volumetric Steam)
    # 9.1s - 10.0s: Cena 5 — Transição contínua pelo vapor quente de volta à Cena 1 (Loop perfeito)
    # -------------------------------------------------------------------------

    steam_intensity = 0.0
    oven_flash = 0.0

    if t < 1.3:
        # Cena 1: Raw stretched dough on stone slab
        base_frame = imgs["stage1_dough"].copy()

    elif t < 2.8:
        # Cena 2A: Spiral spreading of crushed San Marzano tomato sauce from center outward
        p = float(smoothstep(1.3, 2.7, t))
        # Spiral wave: angle wrapped with radius so sauce swirls outward like a ladle
        angle_norm = (theta_pizza + math.pi) / (2.0 * math.pi)  # [0, 1]
        spiral_front = p * 1.25 - 0.18 * angle_norm
        sauce_mask = smoothstep(r_pizza - 0.12, r_pizza + 0.04, spiral_front) * pizza_interior_mask
        sauce_mask = cv2.GaussianBlur(sauce_mask, (21, 21), 0)[..., None]
        base_frame = (1.0 - sauce_mask) * imgs["stage1_dough"] + sauce_mask * imgs["stage2_sauce"]

    elif t < 4.3:
        # Cena 2B: Cascading placement of fresh mozzarella and pepperoni slices with physical downward settle
        p = float(smoothstep(2.8, 4.2, t))
        angle_norm = (theta_pizza + math.pi) / (2.0 * math.pi)
        sector_prog = np.clip((p * 1.45 - 0.45 * angle_norm), 0.0, 1.0)
        sector_mask = smoothstep(0.0, 1.0, sector_prog) * pizza_interior_mask
        sector_mask = cv2.GaussianBlur(sector_mask, (25, 25), 0)[..., None]

        # Physical downward settling offset as toppings land
        dy_drop = -16.0 * (1.0 - p) ** 2
        falling_toppings = shift_vertical_with_blur(imgs["stage3_raw_toppings"], dy_drop)
        base_frame = (1.0 - sector_mask) * imgs["stage2_sauce"] + sector_mask * falling_toppings

    elif t < 5.9:
        # Cena 3: Wood-Fired Oven Baking Transformation (Optical Flow Morph + 420°C Oven Glow Sweep)
        p = float(smoothstep(4.3, 5.8, t))
        morphed = morph_with_flow(imgs["stage3_raw_toppings"], imgs["stage4_baked"], flow_3_to_4, p)
        # Diagonal thermal wave sweeping from the wood-fired oven (top-right) to bottom-left
        diag_coord = (1.0 - xn) * 0.6 + yn * 0.4
        thermal_wave = smoothstep(diag_coord - 0.25, diag_coord + 0.15, p * 1.2)
        thermal_mask = cv2.GaussianBlur(thermal_wave, (31, 31), 0)[..., None]
        base_frame = (1.0 - thermal_mask) * imgs["stage3_raw_toppings"] + thermal_mask * morphed
        # Warm golden oven fire flare peaking mid-bake
        oven_flash = math.sin(p * math.pi) * 0.28
        steam_intensity = p * 0.45

    elif t < 7.1:
        # Cena 4A: Radial placement of the 6 fresh basil leaves followed by the creamy center burrata
        if t < 6.45:
            p_basil = float(smoothstep(5.9, 6.42, t))
            dy_basil = -12.0 * (1.0 - p_basil) ** 2
            basil_layer = shift_vertical_with_blur(imgs["stage5_basil"], dy_basil)
            mask_b = cv2.GaussianBlur(np.full((H, W), p_basil, dtype=np.float32) * pizza_interior_mask, (21, 21), 0)[..., None]
            base_frame = (1.0 - mask_b) * imgs["stage4_baked"] + mask_b * basil_layer
            steam_intensity = 0.45 + 0.15 * p_basil
        else:
            p_burrata = float(smoothstep(6.45, 7.05, t))
            dy_burrata = -15.0 * (1.0 - p_burrata) ** 2
            burrata_layer = shift_vertical_with_blur(imgs["stage6_original_hero"], dy_burrata)
            # Radial center mask for the burrata crowning the center of the pizza
            burrata_region = np.clip(1.0 - np.clip((r_pizza - 0.48) / 0.22, 0.0, 1.0), 0.0, 1.0)
            mask_c = cv2.GaussianBlur(burrata_region * p_burrata + p_burrata * 0.35, (25, 25), 0)
            mask_c = np.clip(mask_c, 0.0, 1.0)[..., None]
            base_frame = (1.0 - mask_c) * imgs["stage5_basil"] + mask_c * burrata_layer
            steam_intensity = 0.60 + 0.25 * p_burrata

    elif t < 9.1:
        # Cena 4B: Resultado Final — Exact Original Hero Pizza with rich rising hot steam
        p_hold = float(smoothstep(7.1, 8.2, t))
        # Blend subtle natural steam highlights from stage7 while preserving 100% of stage6_original_hero fidelity
        steam_photo_blend = 0.38 * math.sin(p_hold * math.pi * 0.5)
        base_frame = (1.0 - steam_photo_blend) * imgs["stage6_original_hero"] + steam_photo_blend * imgs["stage7_steam_hero"]
        steam_intensity = 0.90

    else:
        # Cena 5: Seamless Loop Transition through a rising warm steam veil + oven glow
        p_loop = float(smoothstep(9.1, 10.0, t))
        # Soft radial-vertical dissolve veiled by rising steam
        veil_mask = smoothstep(0.0, 1.0, p_loop)
        base_frame = (1.0 - veil_mask) * imgs["stage6_original_hero"] + veil_mask * imgs["stage1_dough"]
        steam_intensity = 0.90 * (1.0 - p_loop) + 0.45 * math.sin(p_loop * math.pi)
        oven_flash = 0.18 * math.sin(p_loop * math.pi)

    # -------------------------------------------------------------------------
    # ADD LIVING WOOD-FIRED OVEN FLAME FLICKER & WARM RIM LIGHTING
    # -------------------------------------------------------------------------
    flicker = (
        0.06 * math.sin(2.0 * math.pi * 2.0 * t_norm)
        + 0.04 * math.cos(2.0 * math.pi * 5.0 * t_norm)
        + oven_flash
    )
    warm_tint = np.array([1.0, 0.58, 0.20], dtype=np.float32).reshape((1, 1, 3))
    base_frame = np.clip(base_frame + (oven_mask[..., None] * flicker) * warm_tint, 0.0, 1.0)

    # -------------------------------------------------------------------------
    # ADD VOLUMETRIC RISING STEAM PLUMES (Cenas 3, 4 & 5)
    # -------------------------------------------------------------------------
    if steam_intensity > 0.01:
        steam_alpha = sample_steam_field(t_norm, intensity=steam_intensity * 0.42)
        # Warm backlit steam color (subtle warm ivory near the oven, soft white over the burrata)
        steam_color = np.array([0.98, 0.95, 0.91], dtype=np.float32).reshape((1, 1, 3))
        base_frame = base_frame * (1.0 - steam_alpha * 0.65) + steam_color * (steam_alpha * 0.65)
        base_frame = np.clip(base_frame, 0.0, 1.0)

    # -------------------------------------------------------------------------
    # APPLY CINEMATIC CAMERA DOLLY / SLOW PUSH-IN (100% Periodic for Seamless Loop)
    # -------------------------------------------------------------------------
    # Zoom peaks during Scene 4 (the finished Hero pizza) and returns smoothly to 1.00 at t=0/10s
    zoom = 1.0 + 0.048 * (0.5 - 0.5 * math.cos(2.0 * math.pi * t_norm))
    pan_x = 0.008 * math.sin(2.0 * math.pi * t_norm) * W
    pan_y = -0.006 * (0.5 - 0.5 * math.cos(2.0 * math.pi * t_norm)) * H

    M_cam = cv2.getRotationMatrix2D((W * 0.51, H * 0.54), 0.0, zoom)
    M_cam[0, 2] += pan_x
    M_cam[1, 2] += pan_y
    final_frame = cv2.warpAffine(base_frame, M_cam, (W, H), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)

    # Convert to uint8 BGR and save frame
    out_bgr = cv2.cvtColor((np.clip(final_frame, 0.0, 1.0) * 255.0).astype(np.uint8), cv2.COLOR_RGB2BGR)
    cv2.imwrite(os.path.join(frames_dir, f"frame_{f_idx:04d}.jpg"), out_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 95])

print("Frames rendered. Encoding H.264 MP4 videos (Desktop HD 1280x720 + Mobile Optimized 854x480)...")

desktop_mp4 = os.path.join(OUT_DIR, "hero_pizza_cinematic.mp4")
mobile_mp4 = os.path.join(INTER_DIR, "hero_pizza_cinematic_mobile.mp4")

# Encode Desktop HD MP4 (1280x720, H.264 High Profile, yuv420p, no audio, faststart)
subprocess.run([
    "ffmpeg", "-y",
    "-framerate", str(FPS),
    "-i", os.path.join(frames_dir, "frame_%04d.jpg"),
    "-c:v", "libx264",
    "-profile:v", "high",
    "-pix_fmt", "yuv420p",
    "-crf", "21",
    "-preset", "slow",
    "-an",
    "-movflags", "+faststart",
    desktop_mp4
], check=True)

# Encode Mobile / Embedded MP4 (854x480, H.264, yuv420p, no audio, faststart, ultra-fast load)
subprocess.run([
    "ffmpeg", "-y",
    "-framerate", str(FPS),
    "-i", os.path.join(frames_dir, "frame_%04d.jpg"),
    "-vf", "scale=854:480:flags=lanczos",
    "-c:v", "libx264",
    "-profile:v", "main",
    "-pix_fmt", "yuv420p",
    "-crf", "24",
    "-preset", "slow",
    "-an",
    "-movflags", "+faststart",
    mobile_mp4
], check=True)

print("Desktop MP4 size:", os.path.getsize(desktop_mp4))
print("Mobile MP4 size:", os.path.getsize(mobile_mp4))

# Build a visual verification contact sheet comparing the 6 scenes + final comparison against Original Hero
sheet_frames = [0, 48, 88, 128, 158, 195]  # Frame indices across Scenes 1, 2A, 2B, 3, 4A, 4B
tiles = []
labels = [
    "Cena 1: Massa na Pedra (0.0s)",
    "Cena 2A: Molho San Marzano (2.0s)",
    "Cena 2B: Mussarela & Pepperoni (3.7s)",
    "Cena 3: Assada no Forno 420C (5.3s)",
    "Cena 4A: Manjericao & Burrata (6.6s)",
    "Cena 4B: Pronta Soltando Vapor (8.1s)",
]
for idx, lbl in zip(sheet_frames, labels):
    im_f = cv2.imread(os.path.join(frames_dir, f"frame_{idx:04d}.jpg"))
    im_f = cv2.resize(im_f, (640, 360))
    cv2.rectangle(im_f, (10, 10), (430, 46), (18, 16, 14), -1)
    cv2.putText(im_f, lbl, (20, 35), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 255, 255), 2, cv2.LINE_AA)
    tiles.append(im_f)

row1 = np.hstack(tiles[0:2])
row2 = np.hstack(tiles[2:4])
row3 = np.hstack(tiles[4:6])
contact_sheet = np.vstack([row1, row2, row3])
contact_sheet_path = os.path.join(INTER_DIR, "hero_video_contact_sheet.png")
cv2.imwrite(contact_sheet_path, contact_sheet)
print("Saved contact sheet:", os.path.abspath(contact_sheet_path))
