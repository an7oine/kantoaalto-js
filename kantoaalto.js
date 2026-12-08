"use strict";

(function () {
  /*
   * Kantoaallon tilakoodit.
   */
  const TILA = {
    alustettu: 1,
    yhdistetty: 2,
    katkennut: 3,
    virhe: 4
  };

  /*
   * Virhekoodit eri Websocket-katkaisutilanteissa.
   */
  const VIRHE = {
    1002: "Protocol error",
    1003: "Unsupported data",
    1007: "Invalid frame payload data",
    1008: "Policy violation",
    1009: "Message too big",
    1010: "Mandatory extension",
    1015: "TLS handshake"
  };

  /*
   * Promise-alaluokka, joka mahdollistaa `resolve`- tai `reject`-kutsun
   * alkuperäisen sitoumuskoodin ulkopuolelta.
   */
  function Sitoumus () {
    let resolve, reject, promise = new Promise((_resolve, _reject) => {
      resolve = _resolve, reject = _reject
    })
    return Object.assign(promise, {resolve, reject});
  }

  /*
   * Asynkroninen lipputoteutus.
   *
   * Lippu + Jono: vrt. https://stackoverflow.com/a/50398038
   */
  function Lippu (koko) {
    this.koko = koko;
    this._jono = [];
  }
  Object.assign(Lippu.prototype, {
    nosta: function () {
      this.koko++;
      this._jono.pop()?.();
    },
    laske: function () {
      let tulos = Promise.resolve();
      if (! this.koko || this._jono.length > 0)
        tulos = new Promise(function (resolve) {
          this._jono.unshift(resolve);
        }.bind(this));
      this.koko--;
      return tulos;
    }
  });

  /*
   * Asynkroninen jonototeutus.
   */
  function Jono (koko) {
    this.koko = koko;
    this._odottaaSaapuvaa = new Lippu(0);
    this._odottaaLahtevaa = new Lippu(koko);
    this._jono = [];
  }
  Object.assign(Jono.prototype, {
    saapuva: function (alkio) {
      return new Promise(function (resolve) {
        this._odottaaLahtevaa.laske().then(function () {
          this._jono.unshift(alkio);
          this._odottaaSaapuvaa.nosta();
          resolve();
        }.bind(this));
      }.bind(this));
    },
    lahteva: function () {
      return new Promise(function (resolve) {
        this._odottaaLahtevaa.nosta();
        this._odottaaSaapuvaa.laske().then(function () {
          resolve(this._jono.pop());
        }.bind(this));
      }.bind(this));
    }
  });

  /*
   * Katkaisun kestävä, `Promise`-pohjainen toteutus Websocket-datayhteyden
   * käsittelyyn.
   *
   * Parametrit:
   * - url: WS-yhteysosoite, oletuksena nykyinen sivu (location.pathname)
   * - parametrit: yhteyden yksityiskohdat; ks. alempana.
   */
  function Kantoaalto (url, parametrit) {
    this.url = url ?? location.pathname;
    this.parametrit = Object.assign({
      // Avataanko yhteys automaattisesti heti?
      avaaAutomaattisesti: true,

      // Viive millisekunneissa, jolla eri tyyppisissä WS-katkaisutilanteissa
      // yritetään yhdistää uudelleen.
      // Viive kaksinkertaistuu jokaisen epäonnistuneen yrityksen jälkeen,
      // kunnes yhteys muodostetaan jälleen onnistuneesti.
      yhdistaUudelleen: {
        1001: 2000,  // "Going Away" (palvelin tai selain päätti yhteyden).
        1006: 500,   // "Abnormal Closure"
        1012: 500,   // "Service Restart"
        1013: 1000,  // "Try Again Later"
        1014: 500,   // "Bad Gateway"
      },

      // Puskuroitavien, saapuneiden viestien enimmäismäärä.
      jono: 10,

      // Kättelydata, joka lähetetään palvelimelle yhdistämisen jälkeen.
      kattelydata: null,

      // Funktio, joka toimittaa tarvittavan kättelyn palvelimen kanssa.
      // Lähetys CONNECTING-tilassa heittää InvalidStateErrorin.
      kattely: function (websocket) {
        if (!this.kattelydata)
          return;
        if (websocket.readyState !== WebSocket.OPEN)
          return;
        websocket.send(this.kattelydata);
      }
    }, parametrit);
    this.tila = TILA.alustettu;

    this._epaonnistunutYhdistaminen = 0;
    this._yhteydenMuodostus = Sitoumus();
    this._yhteysvirhe = Sitoumus();
    this._yhteydenKatkaisu = Sitoumus();

    this._vastaanotto = new Jono(10);

    // Sitoumus _yhteysvirhe täyttyy, kun _yhteydenMuodostus hylätään
    // (ensimmäisen kerran).
    this._yhteydenMuodostus.catch(
      this._yhteysvirhe.resolve.bind(this._yhteysvirhe)
    );

    // Avataan yhteys tarvittaessa heti.
    if (this.parametrit.avaaAutomaattisesti)
      this._avaaYhteys();
  }

  Object.assign(Kantoaalto.prototype, {
    /*
     * Avataan yhteys annettuun osoitteeseen.
     */
    _avaaYhteys: function () {
      if (this._uudelleenyhdistys) {
        window.clearTimeout(this._uudelleenyhdistys);
        this._uudelleenyhdistys = null;
      }
      // Avoin tai vasta avautuva yhteys kelpaa. Toinen soketti
      // jäisi kättelyssä CONNECTING-tilaan.
      let nykyinen = this._websocket;
      if (nykyinen && (
        nykyinen.readyState === WebSocket.CONNECTING
        || nykyinen.readyState === WebSocket.OPEN
      ))
        return;
      this._websocket = new WebSocket(this.url);
      Object.assign(this._websocket, {
        onopen: this._onopen.bind(this),
        onclose: this._onclose.bind(this),
        onerror: this._onerror.bind(this),
        onmessage: this._onmessage.bind(this)
      });
    },

    _yhdistaUudelleen: function (viive) {
      if (this._uudelleenyhdistys)
        return;
      this._uudelleenyhdistys = window.setTimeout(function () {
        this._uudelleenyhdistys = null;
        this._avaaYhteys();
      }.bind(this), viive);
    },

    /*
     * Websocket-protokollan mukaiset toteutukset.
     */
    _onopen: function (e) {
      if (e.target !== this._websocket)
        return;
      this.tila = TILA.yhdistetty;
      this._epaonnistunutYhdistaminen = 0;
      this.parametrit.kattely(e.target);
      this._yhteydenMuodostus.resolve([e, e.target]);
      this._yhteydenKatkaisu = Sitoumus();
    },
    _onclose: function (e) {
      if (e.target !== this._websocket)
        return;
      let yhdistaUudelleen = this.parametrit.yhdistaUudelleen[[e.code]];
      let virhe = VIRHE[[e.code]];
      this.tila = TILA.katkennut;

      if (yhdistaUudelleen) {
        this._yhdistaUudelleen(
          yhdistaUudelleen * (++this._epaonnistunutYhdistaminen)
        );
      }
      else if (e.code > 1000)
        this._yhteydenMuodostus.reject([e, virhe, e.reason]);

      let vanha = this._yhteydenMuodostus;
      this._yhteydenMuodostus = Sitoumus()
      this._yhteydenMuodostus.then(vanha.resolve).catch(
        this._yhteysvirhe.resolve.bind(this._yhteysvirhe)
      );
      this._yhteydenKatkaisu.resolve(e);
    },
    _onerror: function (e) {
      if (e.target !== this._websocket)
        return;
      let yhdistaUudelleen = this.parametrit.yhdistaUudelleen[[e.code]];
      this.tila = TILA.virhe;

      if (yhdistaUudelleen) {
        this._yhdistaUudelleen(
          yhdistaUudelleen * (++this._epaonnistunutYhdistaminen)
        );
      }
      else if (e.code > 1000)
        this._yhteydenMuodostus.reject([e, virhe, e.reason]);

      let vanha = this._yhteydenMuodostus;
      this._yhteydenMuodostus = Sitoumus()
      this._yhteydenMuodostus.then(vanha.resolve);
      this._yhteydenKatkaisu.resolve(e);
    },
    _onmessage: function (e) {
      if (e.target !== this._websocket)
        return;
      this._vastaanotto.saapuva(e.data);
    },

    /*
     * Lähetetään annettu data, kun yhteys on avoinna.
     */
    laheta: function (data) {
      return this.then(function () {
        this._websocket.send(data);
      }.bind(this));
    },
    /*
     * Palautetaan sitoumus, joka täyttyy saapuvalla datalla.
     */
    vastaanota: function () {
      return this._vastaanotto.lahteva();
    },

    /*
     * Palauttaa sitoumuksen, joka täyttyy seuraavan onnistuneen
     * Websocket-yhteyden muodostamisen jälkeen.
     */
    then: function () {
      return this._yhteydenMuodostus.then(...arguments);
    },
    /*
     * Palauttaa sitoumuksen, joka täyttyy (ensimmäisen) Websocket-
     * yhteyden muodostamiseen liittyvän virhetilanteen jälkeen.
     *
     * Huomaa, että yhteyttä ei muodosteta automaattisesti uudelleen
     * virhetilanteen jälkeen.
     */
    catch: function () {
      return this._yhteysvirhe.then(...arguments);
    },

    /*
     * Palauttaa sitoumuksen, joka täyttyy, kun Websocket-yhteyden
     * muodostamista on yritetty seuraavan kerran.
     */
    finally: function () {
      return this._yhteydenMuodostus.finally(...arguments);
    },

    /*
     * Palauttaa sitoumuksen, joka täyttyy, kun Websocket-yhteys
     * katkeaa seuraavan kerran.
     */
    katkaistu: function () {
      return this._yhteydenKatkaisu;
    },

    /*
     * Sulje (avoin) Websocket-yhteys annetulla koodilla (oletus 1000).
     */
    sulje: function (koodi) {
      return this.then(function () {
        this._websocket.close(koodi ?? 1000)
      }.bind(this));
    },

    /*
     * Avaa yhteys tarvittaessa (uudelleen).
     */
    avaa: function () {
      if (this.tila != TILA.yhdistetty) {
        this._avaaYhteys();
        return this.then();
      }
      return Promise.resolve();
    }
  });

  /*
   * Tarjotaan globaaliin nimiavaruuteen:
   * - Kantoaalto
   * - Kantoaalto.TILA
   * - Kantoaalto.VIRHE
   * - Kantoaalto.Jono
   * - Kantoaalto.Lippu
   * - Kantoaalto.Sitoumus.
   */

  window.Kantoaalto = Object.assign(
    Kantoaalto,
    {VIRHE, TILA, Jono, Lippu, Sitoumus}
  );
})();
