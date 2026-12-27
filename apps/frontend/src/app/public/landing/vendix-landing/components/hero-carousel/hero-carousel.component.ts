import { Component, OnInit, OnDestroy, PLATFORM_ID, Inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { RouterModule } from '@angular/router';

@Component({
  selector: 'app-hero-carousel',
  standalone: true,
  imports: [RouterModule],
  templateUrl: './hero-carousel.component.html',
  styleUrls: ['./hero-carousel.component.scss'],
})
export class HeroCarouselComponent implements OnInit, OnDestroy {
  private isBrowser: boolean;

  constructor(@Inject(PLATFORM_ID) platformId: object) {
    this.isBrowser = isPlatformBrowser(platformId);
  }
  slides = [
    {
      image: 'assets/images/carrusel/1.webp',
      message: 'Transforma tu Negocio Hoy',
      subtitle:
        'Con Vendix, tienes el poder de unificar tu inventario, ventas y clientes en una sola plataforma impulsada por IA.',
      buttonText: 'Comenzar Transformación',
      buttonLink: '/auth/register',
      secondaryButtonText: 'Ver Demo en Vivo',
    },
    {
      image: 'assets/images/carrusel/2.webp',
      message: 'Comercio Unificado, Experiencia Inigualable',
      subtitle:
        'Ofrece a tus clientes una experiencia de compra fluida y consistente en todos tus canales de venta.',
      buttonText: 'Descubre la Plataforma',
      buttonLink: '/auth/register',
      secondaryButtonText: 'Casos de Éxito',
    },
    {
      image: 'assets/images/carrusel/3.webp',
      message: 'Tu Marca, Tu Imperio Digital',
      subtitle:
        'Personaliza cada aspecto de tu tienda online y crea una marca que tus clientes amarán con IA personalizada.',
      buttonText: 'Crea tu Tienda',
      buttonLink: '/auth/register',
      secondaryButtonText: 'Habla con un Experto',
      secondaryButtonLink:
        'mailto:quicks.dev@gmail.com?subject=Quiero%20hablar%20con%20un%20experto%20de%20Vendix',
    },
    {
      image: 'assets/images/carrusel/4.webp',
      message: 'Escala Sin Límites',
      subtitle:
        'Nuestra arquitectura robusta está diseñada para crecer contigo, desde tu primera venta hasta millones.',
      buttonText: 'Ver Planes',
      buttonLink: '#pricing',
      secondaryButtonText: 'Arquitectura',
    },
    {
      image: 'assets/images/carrusel/5.webp',
      message: 'Inteligencia de Negocio a tu Alcance',
      subtitle:
        'Toma decisiones basadas en datos con nuestros reportes y análisis avanzados en tiempo real.',
      buttonText: 'Conoce los Reportes',
      buttonLink: '#features',
      secondaryButtonText: 'Precios',
    },
    {
      image: 'assets/images/carrusel/6.webp',
      message: 'Únete a la Revolución del E-commerce',
      subtitle:
        'Miles de emprendedores ya están construyendo el futuro del comercio inteligente con Vendix. ¿Estás listo?',
      buttonText: 'Regístrate Ahora',
      buttonLink: '/auth/register',
      secondaryButtonText: 'Comunidad',
    },
    {
      image: 'assets/images/carrusel/7.webp',
      message: 'Innovación Constante',
      subtitle:
        'Nos mantenemos a la vanguardia de la tecnología para que siempre tengas las mejores herramientas IA.',
      buttonText: 'Novedades',
      buttonLink: '/auth/register',
      secondaryButtonText: 'Roadmap',
    },
  ];

  config = {
    spaceBetween: 0,
    slidesPerView: 1,
    pagination: {
      clickable: true,
      dynamicBullets: true,
      dynamicMainBullets: 3,
    },
    loop: true,
    autoplay: {
      delay: 5000,
      disableOnInteraction: false,
    },
    effect: 'fade',
    fadeEffect: {
      crossFade: true,
    },
    speed: 1000,
    allowTouchMove: true,
    grabCursor: true,
  };

  readonly currentSlideIndex = signal(0);
  /** Fotos ya pedidas: la primera al abrir y, cuando carga la visible, la que sigue. */
  readonly requested = signal<ReadonlySet<number>>(new Set([0]));
  private autoplayInterval: any;

  ngOnInit() {
    // Only start autoplay in the browser — setInterval prevents SSR app stability
    if (this.isBrowser) {
      this.startAutoplay();
    }
  }

  nextSlide() {
    this.show((this.currentSlideIndex() + 1) % this.slides.length);
  }

  previousSlide() {
    this.show((this.currentSlideIndex() - 1 + this.slides.length) % this.slides.length);
  }

  goToSlide(index: number) {
    this.show(index);
    this.resetAutoplay();
  }

  /** Con la foto visible ya cargada, adelanta la siguiente para que no aparezca en blanco. */
  requestNext(index: number) {
    if (index === this.currentSlideIndex()) this.request((index + 1) % this.slides.length);
  }

  private show(index: number) {
    const loaded = this.requested().has(index);
    this.request(index);
    this.currentSlideIndex.set(index);
    // Si ya estaba pedida, su `load` pudo pasar antes de mostrarse.
    if (loaded) this.request((index + 1) % this.slides.length);
  }

  private request(index: number) {
    this.requested.update((requested) => new Set(requested).add(index));
  }

  private startAutoplay() {
    this.autoplayInterval = setInterval(() => {
      this.nextSlide();
    }, 5000);
  }

  private resetAutoplay() {
    if (this.autoplayInterval) {
      clearInterval(this.autoplayInterval);
      this.startAutoplay();
    }
  }

  ngOnDestroy() {
    if (this.autoplayInterval) {
      clearInterval(this.autoplayInterval);
    }
  }
}
